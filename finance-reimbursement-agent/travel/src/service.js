// ============================================================================
// travel · 差旅报销模块 服务层（F06-F10）
// 责任人 B   版本 V1.0   日期 2026-10-21
// ----------------------------------------------------------------------------
// 与 A 模块共用：biz_reimburse / biz_expense_item / a_attachment / sys_delegation
// 与 C 模块联动：budget（预占/占用/释放）、writeoff（冲抵预占/核销/付款）
// 与 D 模块联动：提交与补交后触发 audit.runAudit + reminder.generateReminders
// 制度依据：D 知识库 RULE-TRAVEL-V1（CL-TRAVEL-001~005，见 review/db/schema.sql）
// ============================================================================
import { randomUUID } from 'node:crypto';
import { getDb, guarded } from '../../funds/src/db/database.js';
import { withTransaction, idempotent, nextBizNo } from '../../funds/src/db/tx.js';
import { row, rows, checkDelegation, resolveHandler, resolveOperator } from '../../funds/src/service/common.js';
import { parseMoneyToCents, assertPositiveCents } from '../../funds/src/domain/money.js';
import * as budget from '../../funds/src/service/budgetSvc.js';
import * as writeoff from '../../funds/src/service/writeoff.js';
import {policyParameter,listKnowledge,policyAppliesDate} from '../../review/src/knowledge.js';
import { fail, finance, hash } from '../../daily/src/auth.js';

const now = () => new Date().toISOString();
const editable = new Set(['DRAFT', 'RETURNED', 'WITHDRAWN']);
const TIER1_CITIES = new Set(policyParameter('hotel_city_tier1'));
export const RULES = {version:'SIM-FIN-2026-01',source:'制度知识库_课程模拟版',
  clauses:listKnowledge().clauses.filter(c=>['FIN-033','FIN-036','FIN-037','FIN-039','FIN-041','FIN-042','FIN-043','FIN-048'].includes(c.id))};
export const TYPE_LABELS = { TRANSPORT: '交通', HOTEL: '住宿', ALLOWANCE: '差旅补助', TRAVEL: '其他差旅' };
const SAFE_TRANSPORT_CLASS = new Set(['高铁二等座', '经济舱', '火车硬座', '大巴']);

function tierOf(city) { return TIER1_CITIES.has(String(city ?? '').trim()) ? 'TIER1' : 'NORMAL'; }
function stdOfNight(tier) { return Math.round(Number(policyParameter(tier === 'TIER1' ? 'hotel_domestic_tier1' : 'hotel_domestic_other'))*100); }   // 每间每晚，以制度参数为准
function stdOfAllowance() { return Math.round(Number(policyParameter('meal_domestic'))*100); }
function diffDays(from, to) {
  const a = Date.parse(from), b = Date.parse(to);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86400000);
}

function load(no) {
  const d = row(getDb().prepare(`SELECT r.*,e.emp_no AS applicant_emp_no,e.emp_name AS applicant_name,
    b.round,b.last_reason,b.rule_version,b.travel_title,b.biz_proof_type,b.biz_proof_desc,
    b.planned_from,b.planned_to,b.planned_city,b.planned_tier,b.approval_basis
    FROM biz_reimburse r JOIN b_document b USING(rb_no)
    JOIN sys_employee e ON e.emp_id=r.applicant_emp_id WHERE r.rb_no=?
    AND NOT EXISTS(SELECT 1 FROM b_deleted_draft z WHERE z.rb_no=r.rb_no)`).get(no));
  if (!d) fail('差旅报销单不存在', 'NOT_FOUND', 404);
  return d;
}
function legs(no) {
  return rows(getDb().prepare(`SELECT leg_no,leg_from_date,leg_to_date,from_city,to_city,city_tier,nights,change_basis
    FROM b_itinerary WHERE rb_no=? ORDER BY leg_id`).all(no));
}
function items(no) {
  return rows(getDb().prepare(`SELECT i.*,x.invoice_no,x.merchant,t.leg_no,t.order_no,t.ticket_no,t.class_grade,t.route,t.hotel_city,
    t.checkin_date,t.nights,t.standard_cents,t.exceed_cents,t.check_verdict,t.exception_basis,
    t.allowance_days,t.allowance_std_cents,t.clause_id,t.checked_at FROM biz_expense_item i
    LEFT JOIN a_item_info x USING(item_no) LEFT JOIN b_item_travel t USING(item_no) WHERE i.rb_no=? ORDER BY i.item_id`).all(no)).map(i => {
    const hotel=i.expenseType==='HOTEL'?checkHotel({cents:i.amountAppliedCents,nights:i.nights},tierOf(i.hotelCity)):null;
    return {...i,...(hotel?{standardCents:hotel.std,exceedCents:hotel.exceed,checkVerdict:hotel.verdict,clauseId:hotel.clauseId}:{}),
      attachments: rows(getDb().prepare('SELECT attachment_id,filename,mime,sha256,created_at FROM a_attachment WHERE item_no=?').all(i.itemNo))};
  });
}
function event(no, action, op, before, reason = '') {
  const d = load(no);
  getDb().prepare(`INSERT INTO b_history(rb_no,action,operator_emp_no,created_at,before_status,after_status,reason,snapshot_json)
    VALUES (?,?,?,?,?,?,?,?)`).run(no, action, op.empNo, now(), before, d.rbStatus, reason,
      JSON.stringify({ document: d, legs: legs(no), items: items(no) }));
}
function bump(no, fields = {}) {
  const keys = Object.keys(fields);
  getDb().prepare(`UPDATE biz_reimburse SET ${keys.map(k => k + '=?').join(',')}${keys.length ? ',' : ''}
    version=version+1,updated_at=? WHERE rb_no=?`).run(...Object.values(fields), now(), no);
}
function atomic(key, scope, payload, fn) {
  if (!key || typeof key !== 'string' || key.length > 160) fail('写操作需要有效idemKey', 'IDEM_KEY_REQUIRED');
  const { result, replayed } = withTransaction(db => idempotent(db, { key, scope: 'B_' + scope, payload }, fn));
  return { ...result, replayed };
}
function cleanText(s, label, max = 500) {
  const v = String(s ?? '').trim();
  if (!v || v.length > max) fail(label + '不能为空且不能过长', 'FIELD_REQUIRED');
  return v;
}
function permitted(op, d, action = 'FILL') {
  if (op.canHandleControlled || op.empId === d.ownerEmpId) return true;
  if (op.empId !== d.applicantEmpId) return false;
  return checkDelegation({ ownerEmpId: d.ownerEmpId, agentEmpId: op.empId,
    bizScope: 'TRAVEL', op: action, matterNo: d.matterNo }).valid;
}
function access(op, d, action = 'FILL') {
  if (!permitted(op, d, action)) fail('无权查看或办理本单；代办需有当前有效授权，归属人可接手', 'PERMISSION_DENIED', 403);
}
function editing(op, d, p, action = 'FILL') {
  if (op.empId !== d.ownerEmpId && !(op.empId === d.applicantEmpId && permitted(op, d, action) &&
      checkDelegation({ ownerEmpId: d.ownerEmpId, agentEmpId: op.empId, bizScope: 'TRAVEL', op: action, matterNo: d.matterNo }).valid)) {
    fail('只有归属人或当前获授权的原发起人可以编辑本单', 'PERMISSION_DENIED', 403);
  }
  if (!editable.has(d.rbStatus)) fail('只有草稿、退回或撤回的申请可编辑', 'STATUS_ILLEGAL', 409);
  version(d, p);
}
function version(d, p) {
  if (!Number.isInteger(p.version) || d.version !== p.version) fail('单据已更新，请刷新后重试', 'VERSION_CONFLICT', 409);
}

// ---------------------------------------------------------------------------
// 差旅专属计算：行程晚数、住宿标准校验（F08）、补助计算（F09）
// ---------------------------------------------------------------------------
function normalizeLegs(raw, fallback = '') {
  if (!Array.isArray(raw) || !raw.length || raw.length > 20) fail('需要1至20段实际行程');
  return raw.map((L, n) => {
    const from = String(L.fromDate ?? '').trim(), to = String(L.toDate ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) ||
        new Date(from).toISOString().slice(0, 10) !== from || new Date(to).toISOString().slice(0, 10) !== to)
      fail('行程日期无效（YYYY-MM-DD）');
    const days = diffDays(from, to);
    if (days === null || days < 0) fail('行程结束日期不能早于开始日期');
    const fromCity = cleanText(L.fromCity, '行程出发城市', 50), toCity = cleanText(L.toCity, '行程目的城市', 50);
    return { legNo: String(L.legNo ?? 'L' + (n + 1)).trim().toUpperCase().slice(0, 10),
      fromDate: from, toDate: to, fromCity, toCity,
      cityTier: tierOf(toCity), nights: days,
      changeBasis: String(L.changeBasis ?? fallback ?? '').trim().slice(0, 300) };
  });
}
function checkHotel(item, tier) {
  const std = stdOfNight(tier), nights = item.nights || 0;
  const expected = std * nights;
  const exceed = Math.max(0, item.cents - expected);
  const verdict = exceed === 0 ? 'PASS' : 'EXCEED';
  return { std, nights, expected, exceed, verdict,
    clauseId: 'FIN-041' };
}
function allowanceRows(ls, declarations = []) {
  const byDate = new Map();
  for (const L of ls) for (let date=L.legFromDate;date<=L.legToDate;date=new Date(Date.parse(date)+86400000).toISOString().slice(0,10)) {
    if(byDate.has(date))continue;
    const D=declarations.find(d=>d.date===date), std=stdOfAllowance();
    const ready=D && typeof D.hours==='number' && Number.isFinite(D.hours) && D.hours>=0 && D.hours<=24 && ['breakfast','lunch','dinner'].every(k=>typeof D[k]==='boolean');
    const factor=ready?(D.hours>=Number(policyParameter('meal_full_hours'))?1:D.hours>=Number(policyParameter('meal_half_hours'))?0.5:0):null;
    const ratios=policyParameter('meal_deduction_ratios');
    const deduction=ready?std*((D.breakfast?Number(ratios['早餐']):0)+(D.lunch?Number(ratios['午餐']):0)+(D.dinner?Number(ratios['晚餐']):0)):0;
    byDate.set(date,{legNo:L.legNo+'-'+date,fromDate:date,toDate:date,toCity:L.toCity,cityTier:L.cityTier,nights:1,days:1,
      stdCents:std,subtotalCents:ready?Math.max(0,Math.round(std*factor-deduction)):null,clauseId:'FIN-042',ready:!!ready,
      note:ready?`本人申报：业务${D.hours}小时；供早餐${D.breakfast?'是':'否'}、午餐${D.lunch?'是':'否'}、晚餐${D.dinner?'是':'否'}（FIN-042、FIN-043）`:'请填写业务时长，并确认供餐情况'});
  }
  return [...byDate.values()];
}
function allowanceTotal(rows) { return rows.reduce((s, r) => s + (r.subtotalCents||0), 0); }
function inLegRange(ls, date) {
  return ls.some(L => L.legFromDate <= date && date <= L.legToDate);
}

export function employees() {
  return rows(getDb().prepare(`SELECT emp_no,emp_name,dept_code,dept_name,emp_status FROM sys_employee ORDER BY emp_no`).all());
}
export function options(op, ownerNo = op.empNo) {
  const owner = resolveOperator(ownerNo);
  const allowed = owner.empId === op.empId || getDb().prepare(`SELECT * FROM sys_delegation
    WHERE owner_emp_id=? AND agent_emp_id=? AND deleg_status='ACTIVE'`).all(owner.empId, op.empId).some(d =>
      checkDelegation({ ownerEmpId: owner.empId, agentEmpId: op.empId, delegNo: d.deleg_no, bizScope: 'TRAVEL', op: 'FILL', matterNo: d.matter_no }).valid);
  if (!allowed && !op.canHandleControlled) fail('该归属人未授权你办理差旅报销', 'PERMISSION_DENIED', 403);
  const matters = rows(getDb().prepare(`SELECT * FROM adv_matter WHERE owner_emp_id=? AND biz_category='TRAVEL' AND matter_status='OPEN'`).all(owner.empId));
  return { employees: employees(), matters: matters.filter(m => owner.empId === op.empId || op.canHandleControlled ||
    checkDelegation({ ownerEmpId: owner.empId, agentEmpId: op.empId, bizScope: 'TRAVEL', op: 'FILL', matterNo: m.matterNo }).valid),
    statuses: rows(getDb().prepare("SELECT dict_code,dict_name FROM sys_dict WHERE dict_type='RB_STATUS' ORDER BY sort_no").all()),
    typeLabels: TYPE_LABELS, tierCities: [...TIER1_CITIES], rules: RULES };
}
export function list(op, p = {}) {
  const page = Math.max(1, Number.parseInt(p.page) || 1), pageSize = 10;
  const all = rows(getDb().prepare(`SELECT r.*,e.emp_no AS applicant_emp_no,e.emp_name AS applicant_name,
    b.last_reason,b.travel_title FROM biz_reimburse r JOIN b_document b USING(rb_no)
    JOIN sys_employee e ON e.emp_id=r.applicant_emp_id
    WHERE NOT EXISTS(SELECT 1 FROM b_deleted_draft z WHERE z.rb_no=r.rb_no)
    ORDER BY r.updated_at DESC,r.rb_id DESC`).all())
    .filter(d => permitted(op, d) && (!p.status || d.rbStatus === p.status) &&
      (!p.handleMode || d.handleMode === p.handleMode) &&
      (!p.keyword || [d.rbNo, d.reason, d.travelTitle, d.ownerName, d.ownerEmpNo].some(s => s.includes(p.keyword))) &&
      (!p.owner || d.ownerEmpNo === p.owner));
  return { items: all.slice((page - 1) * pageSize, page * pageSize), pagination: { page, pageSize, total: all.length },
    echo: { conditionCount: ['status', 'handleMode', 'keyword', 'owner'].filter(k => p[k]).length } };
}
export function detail(op, no) {
  const d = load(no); access(op, d);
  const its = items(no);
  return { ...d, legs: legs(no), items: its,
    history: rows(getDb().prepare(`SELECT history_id,action,operator_emp_no,created_at,before_status,after_status,reason
      FROM b_history WHERE rb_no=? ORDER BY history_id DESC`).all(no)),
    writeoff: row(getDb().prepare("SELECT * FROM adv_writeoff WHERE biz_no=? AND wo_status='EFFECTIVE'").get(no)),
    canEdit: editable.has(d.rbStatus) && (op.empId === d.ownerEmpId || (op.empId === d.applicantEmpId && permitted(op, d))),
    allowance: allowanceRows(legs(no)), allowanceTotalCents: allowanceTotal(allowanceRows(legs(no))),
    rules: RULES };
}
export function save(op, p, no = null) {
  if (no) access(op, load(no));
  return atomic(p.idemKey, 'SAVE', { no, emp: op.empNo, ...p }, () => {
    const old = no ? load(no) : null;
    if (old) editing(op, old, p);
    const matter = row(getDb().prepare('SELECT * FROM adv_matter WHERE matter_no=?').get(p.matterNo));
    if (!matter || matter.bizCategory !== 'TRAVEL' || matter.matterStatus !== 'OPEN') fail('请选择开放的差旅业务事项', 'MATTER_INVALID');
    const handler = resolveHandler({ loginEmpNo: op.empNo, handleMode: p.handleMode ?? 'SELF', ownerEmpNo: p.ownerEmpNo,
      bizScope: 'TRAVEL', op: old?.rbStatus === 'RETURNED' ? 'SUPPLEMENT' : 'FILL', matterNo: p.matterNo });
    if (handler.verdict.verdict !== 'PASS') fail(handler.verdict.message, 'PERMISSION_DENIED', 403);
    if (handler.owner.empId !== matter.ownerEmpId) fail('事项与归属人不匹配', 'OWNER_MISMATCH');
    if (old && old.ownerEmpId !== handler.owner.empId) fail('已有单据不可更换归属人，请新建草稿', 'OWNER_IMMUTABLE');

    // 出差申请（计划口径）字段
    const travelTitle = cleanText(p.travelTitle, '出差事由');
    const plannedFrom = String(p.plannedFrom ?? '').trim(), plannedTo = String(p.plannedTo ?? '').trim();
    if (plannedFrom || plannedTo) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(plannedFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(plannedTo) ||
          new Date(plannedFrom).toISOString().slice(0, 10) !== plannedFrom || new Date(plannedTo).toISOString().slice(0, 10) !== plannedTo)
        fail('计划行程日期无效（YYYY-MM-DD）');
      if (diffDays(plannedFrom, plannedTo) < 0) fail('计划结束日期不能早于开始日期');
    }
    const plannedCity = String(p.plannedCity ?? '').trim().slice(0, 50);
    const plannedTier = p.plannedTier === 'TIER1' || p.plannedTier === 'NORMAL' ? p.plannedTier : tierOf(plannedCity);
    const proofType = String(p.bizProofType ?? '').trim();
    if (proofType && !['出差审批单', '会议通知', '参会证明'].includes(proofType)) fail('业务证明类型无效');

    if (!Array.isArray(p.items) || p.items.length > 30) fail('每单最多30条费用明细，草稿阶段可暂不填写');
    const reason = cleanText(p.reason, '报销事由');
    const allowedTypes = new Set(['TRANSPORT', 'HOTEL', 'ALLOWANCE', 'TRAVEL']);
    const preserved=old?items(old.rbNo).filter(i=>i.expenseType==='ALLOWANCE'):[];
    const clean = p.items.filter(i=>!preserved.some(a=>a.itemNo===i.itemNo)).map(i => {
      if (!allowedTypes.has(i.expenseType)) fail('请选择有效费用类型');
      if (i.expenseType === 'ALLOWANCE') fail('差旅补助由补助明细确认自动生成，请勿手工填写');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(i.occurDate) || Number.isNaN(Date.parse(i.occurDate)) || new Date(i.occurDate).toISOString().slice(0, 10) !== i.occurDate) fail('费用发生日期无效');
      const cents = parseMoneyToCents(i.amount, '申请金额'); assertPositiveCents(cents);
      if (!['HAS_INVOICE', 'NO_INVOICE', 'PENDING_INVOICE'].includes(i.invoiceStatus)) fail('票据状态无效');
      const face = i.faceAmount === undefined || i.faceAmount === '' ? null : parseMoneyToCents(i.faceAmount, '票面金额');
      const currency = String(i.currency ?? 'CNY').trim().toUpperCase().slice(0, 8) || 'CNY';
      if (face !== null && face < cents && currency === 'CNY') fail('申请金额不能超过票面金额');
      return { ...i, cents, face, currency,
        invoiceNo: String(i.invoiceNo ?? '').trim().toUpperCase().slice(0, 100),
        merchant: String(i.merchant ?? '').trim().slice(0, 100),
        legNo: String(i.legNo ?? '').trim().toUpperCase().slice(0, 10),
        orderNo: String(i.orderNo ?? '').trim().slice(0, 100),
        ticketNo: String(i.ticketNo ?? '').trim().toUpperCase().slice(0, 100),
        classGrade: String(i.classGrade ?? '').trim().slice(0, 50),
        route: String(i.route ?? '').trim().slice(0, 120),
        hotelCity: String(i.hotelCity ?? '').trim().slice(0, 50),
        checkinDate: String(i.checkinDate ?? '').trim(),
        nights: Math.max(0, Number.parseInt(i.nights) || 0),
        exceptionBasis: String(i.exceptionBasis ?? '').trim().slice(0, 300),
        remark: String(i.remark ?? '').trim().slice(0, 1000) };
    });
    const total = clean.reduce((s, i) => s + i.cents, 0)+preserved.reduce((s,i)=>s+i.amountAppliedCents,0);
    if (!Number.isSafeInteger(total)) fail('申请金额超过安全范围');
    if (total <= 0) fail('申请金额需大于0，请至少填写一条有效费用明细', 'FIELD_REQUIRED');
    const db = getDb(), at = now();
    const rbNo = no ?? nextBizNo(db, { table: 'biz_reimburse', column: 'rb_no', prefix: 'RB-B-', pad: 5 });
    if (!old) {
      db.prepare(`INSERT INTO biz_reimburse(rb_no,biz_category,owner_module,matter_no,applicant_emp_id,owner_emp_id,
        owner_emp_no,owner_name,handle_mode,deleg_no,reason,dept_code,project_code,budget_id,amount_applied_cents,currency,rb_status,created_at,updated_at)
        VALUES (?,'TRAVEL','B',?,?,?,?,?,?,?,?,?,?,?,?,'CNY','DRAFT',?,?)`).run(rbNo, matter.matterNo, op.empId, handler.owner.empId,
          handler.owner.empNo, handler.owner.empName, op.empId === handler.owner.empId ? 'SELF' : 'DELEGATE', handler.delegation?.delegNo ?? null,
          reason, matter.deptCode, matter.projectCode, matter.budgetId, total, at, at);
      db.prepare(`INSERT INTO b_document(rb_no,travel_title,biz_proof_type,biz_proof_desc,planned_from,planned_to,
        planned_city,planned_tier,approval_basis) VALUES (?,?,?,?,?,?,?,?,?)`).run(rbNo, travelTitle, proofType,
          String(p.bizProofDesc ?? '').trim().slice(0, 1000), plannedFrom || null, plannedTo || null, plannedCity, plannedTier,
          String(p.approvalBasis ?? '').trim().slice(0, 500));
    } else {
      bump(rbNo, { matter_no: matter.matterNo, reason, amount_applied_cents: total, budget_id: matter.budgetId,
        dept_code: matter.deptCode, project_code: matter.projectCode, amount_approved_cents: null });
      db.prepare(`UPDATE b_document SET travel_title=?,biz_proof_type=?,biz_proof_desc=?,planned_from=?,planned_to=?,
        planned_city=?,planned_tier=?,approval_basis=? WHERE rb_no=?`).run(travelTitle, proofType,
          String(p.bizProofDesc ?? '').trim().slice(0, 1000), plannedFrom || null, plannedTo || null, plannedCity, plannedTier,
          String(p.approvalBasis ?? '').trim().slice(0, 500), rbNo);
    }
    const kept = preserved.map(i=>i.itemNo);
    for (const i of clean) {
      const existing = i.itemNo && db.prepare('SELECT item_no FROM biz_expense_item WHERE item_no=? AND rb_no=?').get(i.itemNo, rbNo);
      const itemNo = existing ? i.itemNo : `${rbNo}-${randomUUID().slice(0, 8)}`;
      kept.push(itemNo);
      if (existing) {
        db.prepare(`UPDATE biz_expense_item SET expense_type=?,occur_date=?,amount_applied_cents=?,face_amount_cents=?,
          invoice_status=?,remark=?,currency=?,amount_approved_cents=NULL,version=version+1,updated_at=? WHERE item_no=?`)
          .run(i.expenseType, i.occurDate, i.cents, i.face, i.invoiceStatus, i.remark, i.currency, at, itemNo);
        db.prepare('UPDATE a_item_info SET invoice_no=?,merchant=? WHERE item_no=?').run(i.invoiceNo, i.merchant, itemNo);
      } else {
        db.prepare(`INSERT INTO biz_expense_item(item_no,rb_no,expense_type,occur_date,amount_applied_cents,face_amount_cents,invoice_status,remark,currency,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(itemNo, rbNo, i.expenseType, i.occurDate, i.cents, i.face, i.invoiceStatus, i.remark, i.currency, at, at);
        db.prepare('INSERT INTO a_item_info(item_no,invoice_no,merchant) VALUES (?,?,?)').run(itemNo, i.invoiceNo, i.merchant);
      }
      // 差旅扩展 + 住宿标准实时校验（F08）
      const tier = tierOf(i.hotelCity || (i.route.split('→').pop() || ''));
      const hotel = i.expenseType === 'HOTEL' ? checkHotel({ cents: i.cents, nights: i.nights, exceptionBasis: i.exceptionBasis }, tier) : null;
      db.prepare(`INSERT INTO b_item_travel(item_no,leg_no,order_no,ticket_no,class_grade,route,hotel_city,checkin_date,nights,
        standard_cents,exceed_cents,check_verdict,exception_basis,allowance_days,allowance_std_cents,clause_id,checked_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,NULL,?,?)
        ON CONFLICT(item_no) DO UPDATE SET leg_no=excluded.leg_no,order_no=excluded.order_no,ticket_no=excluded.ticket_no,
        class_grade=excluded.class_grade,route=excluded.route,hotel_city=excluded.hotel_city,checkin_date=excluded.checkin_date,
        nights=excluded.nights,standard_cents=excluded.standard_cents,exceed_cents=excluded.exceed_cents,
        check_verdict=excluded.check_verdict,exception_basis=excluded.exception_basis,clause_id=excluded.clause_id,checked_at=excluded.checked_at`)
        .run(itemNo, i.legNo, i.orderNo, i.ticketNo, i.classGrade, i.route, i.hotelCity,
          i.checkinDate || null, i.nights, hotel?.std ?? null, hotel?.exceed ?? 0,
          hotel?.verdict ?? 'PASS', i.exceptionBasis, hotel?.clauseId ?? (i.expenseType==='ALLOWANCE'&&existing?db.prepare('SELECT clause_id FROM b_item_travel WHERE item_no=?').get(itemNo)?.clause_id||'':''), at);
    }
    for (const i of items(rbNo)) if (!kept.includes(i.itemNo)) {
      db.prepare('DELETE FROM b_item_travel WHERE item_no=?').run(i.itemNo);
      db.prepare('DELETE FROM biz_expense_item WHERE item_no=?').run(i.itemNo);
    }
    event(rbNo, old ? 'SAVE' : 'CREATE', op, old?.rbStatus ?? null, old?.rbStatus === 'RETURNED' ? '退回补正后保存' : '保存草稿');
    return { data: detail(op, rbNo) };
  });
}
export function maintainItinerary(op, no, p) {
  return atomic(p.idemKey, 'ITINERARY', { no, emp: op.empNo, ...p }, () => {
    const d = load(no); editing(op, d, p, 'FILL');
    const ls = normalizeLegs(p.legs, p.changeBasis);
    const db = getDb(), at = now();
    db.prepare('DELETE FROM b_itinerary WHERE rb_no=?').run(no);
    for (const L of ls) {
      db.prepare(`INSERT INTO b_itinerary(rb_no,leg_no,leg_from_date,leg_to_date,from_city,to_city,city_tier,nights,change_basis,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(no, L.legNo, L.fromDate, L.toDate, L.fromCity, L.toCity, L.cityTier, L.nights, L.changeBasis, at, at);
    }
    bump(no);
    event(no, 'ITINERARY', op, d.rbStatus, String(p.changeBasis ?? '维护实际行程').trim().slice(0, 300));
    return { data: detail(op, no) };
  });
}
export function upload(op, no, p) {
  return withTransaction(() => {
    const d = load(no); editing(op, d, p, 'UPLOAD');
    if (!items(no).some(i => i.itemNo === p.itemNo)) fail('附件必须关联本单费用', 'NOT_FOUND', 404);
    if (!['application/pdf', 'image/png', 'image/jpeg', 'text/plain'].includes(p.mime)) fail('支持PDF、PNG、JPEG及TXT模拟材料');
    const filename = cleanText(p.filename, '文件名', 180);
    if (typeof p.content !== 'string' || p.content.length > 11 * 1024 * 1024) fail('文件不能超过8MB');
    const bytes = Buffer.from(p.content, 'base64');
    if (!bytes.length || bytes.length > 8 * 1024 * 1024) fail('文件为空或超过8MB');
    const digest = hash(bytes);
    const existing = getDb().prepare('SELECT attachment_id FROM a_attachment WHERE item_no=? AND sha256=?').get(p.itemNo, digest);
    if (!existing) {
      getDb().prepare('INSERT INTO a_attachment VALUES (?,?,?,?,?,?,?)').run(randomUUID(), p.itemNo, filename, p.mime, digest, bytes, now());
      bump(no); event(no, 'UPLOAD', op, d.rbStatus, filename);
    }
    return detail(op, no);
  });
}
export function attachment(op, id) {
  const a = getDb().prepare(`SELECT a.*,i.rb_no FROM a_attachment a JOIN biz_expense_item i USING(item_no) WHERE attachment_id=?`).get(id);
  if (!a) fail('附件不存在', 'NOT_FOUND', 404); access(op, load(a.rb_no)); return a;
}
export function removeAttachment(op, no, id, p) {
  return withTransaction(() => {
    const d = load(no); editing(op, d, p, 'UPLOAD');
    const a = getDb().prepare(`SELECT a.attachment_id FROM a_attachment a JOIN biz_expense_item i USING(item_no) WHERE attachment_id=? AND rb_no=?`).get(id, no);
    if (!a) fail('附件不存在', 'NOT_FOUND', 404);
    getDb().prepare('DELETE FROM a_attachment WHERE attachment_id=?').run(id);
    bump(no); event(no, 'REMOVE_ATTACHMENT', op, d.rbStatus, '移除草稿附件'); return detail(op, no);
  });
}
// ---------------------------------------------------------------------------
// 规则预审（材料/超标/补助/查重/预算/备用金）—— 预审不占资金
// ---------------------------------------------------------------------------
function issuesFor(d) {
  const issues = [], seenTicket = new Set(), seenOrder = new Set(); const db = getDb();
  const ls = legs(d.rbNo);
  if (!String(d.bizProofType ?? '').trim()) issues.push({ rule: 'FIN-033', message: '缺少出差审批单、会议通知或参会证明等业务证明' });
  if (d.bizProofType === '出差审批单' && !String(d.approvalBasis ?? '').trim()) issues.push({ rule: 'FIN-033', message: '出差审批单需填写原申请及批准依据' });
  if (!ls.length) issues.push({ rule: 'R-B02', message: '尚未维护实际行程（至少一段，含实际日期与城市）' });
  if (!items(d.rbNo).length) issues.push({ rule: 'R-B01', message: '尚未填报差旅费用明细（请到差旅费用填报页填写）' });
  for (const [n, i] of items(d.rbNo).entries()) {
    const prefix = `第${n + 1}条费用（${TYPE_LABELS[i.expenseType] ?? i.expenseType}）`;
    if (i.invoiceStatus === 'PENDING_INVOICE') issues.push({ rule: 'FIN-031', message: prefix + '待收票，请补票后再提交' });
    if (i.invoiceStatus === 'HAS_INVOICE' && !i.invoiceNo) issues.push({ rule: 'R-B03', message: prefix + '缺少票据编号' });
    if (i.expenseType !== 'ALLOWANCE' && !i.attachments.length) issues.push({ rule: i.invoiceStatus === 'HAS_INVOICE' ? 'R-B03' : 'FIN-039', message: prefix + '缺少票据、行程单或业务证明附件' });
    if (i.invoiceStatus === 'NO_INVOICE' && String(i.remark ?? '').trim().length < 5) issues.push({ rule: 'FIN-030', message: prefix + '请补充无票原因和业务说明（至少5字）' });
    if (i.currency && i.currency !== 'CNY' && String(i.remark ?? '').trim().length < 5)
      issues.push({ rule: 'R-B06', message: prefix + '海外收据需在说明中注明币种、汇率与折合人民币依据（至少5字）' });
    // 交通凭证与舱位（F07 / CL-TRAVEL-003）
    if (i.expenseType === 'TRANSPORT') {
      if (!i.ticketNo && !i.orderNo) issues.push({ rule: 'FIN-039', message: prefix + '缺少行程单或订票凭证（票号/订单号至少一项）' });
      if (i.classGrade && !SAFE_TRANSPORT_CLASS.has(i.classGrade))
        issues.push({ rule: i.classGrade.includes('舱')?'FIN-037':'FIN-036', message: prefix + `舱位「${i.classGrade}」超出标准，需例外审批` });
      const tk = i.ticketNo ? i.ticketNo : ('ORD:' + i.orderNo);
      if (tk) {
        if (seenTicket.has(tk)) issues.push({ rule: 'R-B04', message: prefix + '与本单其他明细票号/订单号重复' });
        seenTicket.add(tk);
        const dupe = db.prepare(`SELECT r.rb_no FROM b_item_travel t JOIN biz_expense_item i USING(item_no) JOIN biz_reimburse r USING(rb_no)
          WHERE r.biz_category='TRAVEL' AND r.rb_no<>? AND r.rb_status IN ('SUBMITTED','APPROVED','PART_EXECUTED','EXECUTED')
          AND (t.ticket_no=? OR t.order_no=?)`).get(d.rbNo, i.ticketNo || null, i.orderNo || null);
        if (dupe) issues.push({ rule: 'R-B04', message: prefix + '行程单/订单已被单据 ' + dupe.rb_no + ' 使用' });
      }
    }
    // 住宿标准（F08 / CL-TRAVEL-001/002）
    if (i.expenseType === 'HOTEL') {
      if (!i.hotelCity || !i.checkinDate || !i.nights) issues.push({ rule: 'FIN-041', message: prefix + '住宿信息不完整（城市、入住日期、晚数）' });
      if (i.nights && i.nights > 0 && i.checkinDate) {
        const tier = tierOf(i.hotelCity);
        const std = stdOfNight(tier);
        const exceed=Math.max(0,i.amountAppliedCents-std*i.nights);
        if (exceed>0) issues.push({rule:'FIN-041',message:prefix+`超出住宿标准 ${(exceed/100).toFixed(2)} 元（${std/100}元/间/晚×${i.nights}晚）；请调整申报金额，或提供项目负责人审批和财务例外审核材料（FIN-048），仅填写原因不能视为已批准`});
      }
      if (ls.length && i.checkinDate && !inLegRange(ls, i.checkinDate)) issues.push({ rule: 'R-B02', message: prefix + '入住日期不在行程范围内，请核对行程' });
    }
    // 费用日期与行程一致性（日期变更场景）
    if (ls.length && ['TRANSPORT', 'HOTEL'].includes(i.expenseType) && !inLegRange(ls, i.occurDate))
      issues.push({ rule: 'R-B02', message: prefix + '费用发生日期不在行程范围内，请核实或维护行程' });
    for (const a of i.attachments) {
      const dupe = db.prepare(`SELECT r.rb_no FROM a_attachment a JOIN biz_expense_item i USING(item_no) JOIN biz_reimburse r USING(rb_no)
        WHERE a.sha256=? AND r.rb_no<>? AND r.rb_status IN ('SUBMITTED','APPROVED','PART_EXECUTED','EXECUTED')`).get(a.sha256, d.rbNo);
      if (dupe) issues.push({ rule: 'R-B04', message: prefix + '材料与在途或已结算单据 ' + dupe.rb_no + ' 相同，请核实费用关系' });
    }
  }
  return issues;
}
export function preAudit(op, no) {
  const d = load(no); access(op, d);
  const issues = issuesFor(d);
  const balance = guarded(() => row(getDb().prepare('SELECT * FROM v_adv_balance WHERE matter_no=?').get(d.matterNo)));
  if (!balance) fail('关联事项不存在', 'MATTER_INVALID');
  const forecast = budget.forecast({ matterNo: d.matterNo, bizNo: no, bizType: 'TRAVEL', expenseCents: d.amountAppliedCents });
  if (forecast.verdict?.verdict !== 'PASS') issues.push({ rule: 'R-B07', message: forecast.verdict?.message ?? '预算检查未完成' });
  const pending = getDb().prepare(`SELECT app_no FROM adv_application WHERE matter_no=? AND app_status IN ('APPROVED','PART_DISBURSED')
    AND amount_approved_cents>(SELECT COALESCE(SUM(amount_cents),0) FROM adv_disbursement WHERE app_no=adv_application.app_no AND disb_status='DISBURSED')`).get(d.matterNo);
  if (pending) issues.push({ rule: 'R-B07', message: `同事项备用金${pending.app_no}已批准但尚未全部发放，请财务先协调支付安排` });
  const own = getDb().prepare(`SELECT COALESCE(SUM(amount_cents-confirmed_cents),0) n
    FROM adv_offset_occupation WHERE biz_no=? AND occ_status='OCCUPIED'`).get(no).n;
  const offset = Math.min(d.amountApprovedCents ?? d.amountAppliedCents, Math.max(0, balance.offsettableCents + own));
  const allowance = allowanceRows(legs(no));
  return { verdict: issues.length ? 'MISSING_INFO' : 'PASS', issues, balance, forecast: forecast.data,
    offsetCents: offset, supplementCents: (d.amountApprovedCents ?? d.amountAppliedCents) - offset,
    amountKind: d.amountApprovedCents === null ? '申请金额预测，尚非正式批准' : '正式批准金额',
    noInvoiceReview: items(no).some(i => i.invoiceStatus === 'NO_INVOICE'),
    allowance, allowanceTotalCents: allowanceTotal(allowance),
    allowanceNote: '境内餐补基数100元/天：满8小时全额，4至不足8小时半额，不足4小时不计；供餐另扣，需本人逐日申报（FIN-042、FIN-043）。境外餐补请联系财务按制度核对。',
    rules: RULES, note: '人工字段和模拟制度的规则预审；上传票据后在填报页识别并核对字段；未接入官方验票。预审不占资金。' };
}
export function allowancePreview(op, no) {
  const d = load(no); access(op, d);
  const rows_ = allowanceRows(legs(no));
  return { data: { legs: rows_, totalCents: allowanceTotal(rows_), standardCents: { NORMAL: stdOfAllowance(), TIER1: stdOfAllowance() },
    clauseId: 'FIN-042', amountKind: d.amountApprovedCents === null ? '申请口径' : '批准口径' } };
}
// 补助确认：按行程段生成/更新「差旅补助」费用明细（F09）
export function confirmAllowance(op, no, p) {
  return atomic(p.idemKey, 'ALLOWANCE', { no, emp: op.empNo, ...p }, () => {
    const d = load(no); editing(op, d, p, 'FILL');
    const ls = legs(no);
    if (!ls.length) fail('请先维护实际行程', 'ITINERARY_REQUIRED');
    if(!Array.isArray(p.declarations))fail('请逐日填写实际业务时长和供餐情况后确认', 'ALLOWANCE_INFO_REQUIRED');
    if(ls.some(L=>!policyAppliesDate(L.legFromDate)||!policyAppliesDate(L.legToDate)))fail('该行程日期没有适用的餐补制度，请联系财务核对', 'POLICY_DATE_UNSUPPORTED');
    const rows_ = allowanceRows(ls,p.declarations);
    if(!Array.isArray(p.declarations)||p.declarations.length!==rows_.length||new Set(p.declarations.map(d=>d.date)).size!==rows_.length||rows_.some(r=>!r.ready))fail('请逐日填写实际业务时长和供餐情况后确认', 'ALLOWANCE_INFO_REQUIRED');
    const db = getDb(), at = now();
    for(const R of rows_){
      if(R.subtotalCents>0 && db.prepare(`SELECT 1 FROM biz_expense_item i JOIN biz_reimburse r USING(rb_no) WHERE r.owner_emp_id=? AND r.rb_no<>? AND r.rb_status IN ('SUBMITTED','APPROVED','PART_EXECUTED','EXECUTED') AND i.expense_type='ALLOWANCE' AND i.occur_date=?`).get(d.ownerEmpId,no,R.fromDate))fail('当天已有餐补申领，请核对后再提交', 'ALLOWANCE_DUPLICATE');
    }
    for(const old of items(no).filter(i=>i.expenseType==='ALLOWANCE'&&['CL-TRAVEL-004','FIN-042'].includes(i.clauseId))){
      if(!rows_.some(r=>r.legNo===old.legNo&&r.subtotalCents>0)){db.prepare('DELETE FROM b_item_travel WHERE item_no=?').run(old.itemNo);db.prepare('DELETE FROM biz_expense_item WHERE item_no=?').run(old.itemNo);}
    }
    for (const R of rows_) {
      if (R.subtotalCents === 0) continue;
      const existing = db.prepare(`SELECT i.item_no FROM biz_expense_item i JOIN b_item_travel t USING(item_no)
        WHERE i.rb_no=? AND i.expense_type='ALLOWANCE' AND t.leg_no=?`).get(no, R.legNo);
      if (existing) {
        db.prepare(`UPDATE biz_expense_item SET amount_applied_cents=?,face_amount_cents=?,occur_date=?,remark=?,
          amount_approved_cents=NULL,version=version+1,updated_at=? WHERE item_no=?`)
          .run(R.subtotalCents, R.subtotalCents, R.fromDate, R.note, at, existing.item_no);
        db.prepare(`UPDATE b_item_travel SET leg_no=?,allowance_days=?,allowance_std_cents=?,clause_id=?,checked_at=? WHERE item_no=?`)
          .run(R.legNo, R.nights, R.stdCents, R.clauseId, at, existing.item_no);
      } else {
        const itemNo = `${no}-${randomUUID().slice(0, 8)}`;
        db.prepare(`INSERT INTO biz_expense_item(item_no,rb_no,expense_type,occur_date,amount_applied_cents,face_amount_cents,invoice_status,remark,currency,created_at,updated_at)
          VALUES (?,?,'ALLOWANCE',?,?,?,'NO_INVOICE',?, 'CNY',?,?)`).run(itemNo, no, R.fromDate, R.subtotalCents, R.subtotalCents,
            R.note, at, at);
        db.prepare(`INSERT INTO b_item_travel(item_no,leg_no,order_no,ticket_no,class_grade,route,hotel_city,checkin_date,nights,
          standard_cents,exceed_cents,check_verdict,exception_basis,allowance_days,allowance_std_cents,clause_id,checked_at)
          VALUES (?,?,'','','','','',NULL,0,NULL,0,'PASS','',?,?,?,?)`).run(itemNo, R.legNo, R.nights, R.stdCents, R.clauseId, at);
      }
    }
    // 零金额表示明确不申领，仍保存确认历史并清除旧自动补助。
    const total = items(no).reduce((s, i) => s + i.amountAppliedCents, 0);
    bump(no, { amount_applied_cents: total });
    event(no, 'ALLOWANCE_CONFIRM', op, d.rbStatus, `补助明细确认：合计 ${(allowanceTotal(rows_) / 100).toFixed(2)} 元`);
    return { data: detail(op, no) };
  });
}
function release(op, d, reason, key) {
  const p = { loginEmpNo: op.empNo, bizType: 'TRAVEL', bizNo: d.rbNo, reason };
  budget.release({ ...p, idemKey: key + ':budget' }); writeoff.releaseOffset({ ...p, idemKey: key + ':offset' });
}
export function transition(op, no, action, p) {
  const initial = load(no); access(op, initial, action === 'submit' ? 'SUBMIT' : 'FILL');
  return atomic(p.idemKey, action, { no, emp: op.empNo, ...p }, () => {
    const d = load(no); version(d, p); const before = d.rbStatus; const db = getDb();
    const prefix = `IDEM-B-${no}-R${d.round}`;
    if (action === 'delete') {
      editing(op, d, p);
      if (d.rbStatus !== 'DRAFT' || d.round !== 0) fail('只能删除从未提交的草稿，已提交记录必须保留历史', 'STATUS_ILLEGAL', 409);
      event(no, 'DELETE_DRAFT', op, before, '用户确认删除未提交草稿');
      db.prepare('INSERT INTO b_deleted_draft VALUES (?,?,?)').run(no, now(), op.empNo);
      return { data: { rbNo: no, deleted: true } };
    } else if (action === 'submit') {
      editing(op, d, p, 'SUBMIT');
      const audit_ = preAudit(op, no);
      if (audit_.issues.length) fail('请先处理预审问题', 'PRE_AUDIT_FAILED', 409, audit_);
      const round = d.round + 1, key = `IDEM-BUD-${no}-R${round}`;
      budget.occupy({ loginEmpNo: op.empNo, budgetId: d.budgetId, matterNo: d.matterNo, bizType: 'TRAVEL', bizNo: no,
        expenseCents: d.amountAppliedCents, bizVersion: d.version + 1, idemKey: key });
      writeoff.occupyOffset({ loginEmpNo: op.empNo, bizNo: no, bizType: 'TRAVEL', matterNo: d.matterNo,
        amountCents: audit_.offsetCents, idemKey: `IDEM-OCC-${no}-R${round}` });
      bump(no, { rb_status: 'SUBMITTED', submit_at: now() });
      db.prepare('UPDATE b_document SET round=?,last_reason=NULL,submitted_authorization=? WHERE rb_no=?')
        .run(round, JSON.stringify({ operator: op.empNo, checkedAt: now(), delegation: d.delegNo }), no);
    } else if (action === 'withdraw') {
      if (d.rbStatus !== 'SUBMITTED') fail('仅审批中的单据可撤回', 'STATUS_ILLEGAL', 409);
      if (op.empId !== d.ownerEmpId && !checkDelegation({ ownerEmpId: d.ownerEmpId, agentEmpId: op.empId, bizScope: 'TRAVEL', op: 'WITHDRAW', matterNo: d.matterNo }).valid)
        fail('无有效撤回权限', 'PERMISSION_DENIED', 403);
      release(op, d, '申请人撤回', prefix + ':withdraw'); bump(no, { rb_status: 'WITHDRAWN', amount_approved_cents: null });
    } else if (['approve', 'return', 'reject'].includes(action)) {
      finance(op); if (d.rbStatus !== 'SUBMITTED') fail('仅审批中的单据可处理', 'STATUS_ILLEGAL', 409);
      if (action === 'approve') {
        const problems = issuesFor(d);
        if (problems.length) fail('材料或查重检查未通过', 'PRE_AUDIT_FAILED', 409, problems);
        const approved = parseMoneyToCents(p.approvedAmount, '批准金额'); assertPositiveCents(approved);
        if (approved > d.amountAppliedCents) fail('批准金额不能超过申请金额');
        release(op, d, '审批后按批准金额调整', prefix + ':approve-release');
        budget.occupy({ loginEmpNo: op.empNo, budgetId: d.budgetId, matterNo: d.matterNo, bizType: 'TRAVEL', bizNo: no,
          expenseCents: approved, bizVersion: d.version + 1, idemKey: prefix + ':approved-budget' });
        bump(no, { rb_status: 'APPROVED', amount_approved_cents: approved, approve_at: now() });
        const b = row(db.prepare('SELECT * FROM v_adv_balance WHERE matter_no=?').get(d.matterNo));
        writeoff.occupyOffset({ loginEmpNo: op.empNo, bizNo: no, bizType: 'TRAVEL', matterNo: d.matterNo,
          amountCents: Math.min(approved, Math.max(0, b.offsettableCents)), idemKey: prefix + ':approved-offset' });
      } else {
        const reason = cleanText(p.reason, '退回或驳回原因', 4000); release(op, d, reason, prefix + ':' + action);
        bump(no, { rb_status: action === 'return' ? 'RETURNED' : 'REJECTED', amount_approved_cents: null });
        db.prepare('UPDATE b_document SET last_reason=? WHERE rb_no=?').run(reason, no);
      }
    } else if (action === 'settle') {
      finance(op); if (d.rbStatus !== 'APPROVED') fail('仅已批准未核销的单据可结算', 'STATUS_ILLEGAL', 409);
      writeoff.confirm({ loginEmpNo: op.empNo, bizNo: no, bizType: 'TRAVEL', matterNo: d.matterNo,
        version: d.version, idemKey: `IDEM-WO-${no}-R${d.round}` });
    } else if (action === 'pay') {
      finance(op); if (d.rbStatus !== 'PART_EXECUTED') fail('本单没有待补付金额', 'STATUS_ILLEGAL', 409);
      const w = row(db.prepare("SELECT * FROM adv_writeoff WHERE biz_no=? AND wo_status='EFFECTIVE'").get(no));
      writeoff.markPayment({ loginEmpNo: op.empNo, woNo: w.woNo, version: w.version, paymentStatus: 'PAID',
        paymentNo: cleanText(p.paymentNo, '模拟付款凭证号'), idemKey: `IDEM-PAY-${w.woNo}` });
    } else fail('未知操作');
    event(no, action.toUpperCase(), op, before, String(p.reason ?? ''));
    return { data: detail(op, no) };
  });
}
