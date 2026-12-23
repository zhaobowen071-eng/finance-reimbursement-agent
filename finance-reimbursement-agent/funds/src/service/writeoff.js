// writeoff.js · F13 报销核销与差额结算（含 P11 核销及差额结算台账）
// 责任人 C   版本 V1.0   日期 2026-10-18
// 完成标准（《四人小组详细任务安排》第八章 F13）
//   「按批准金额核销，计算补付，保留原费用关联。」
// 权威口径（《完整业务逻辑》第九章，逐字对应）
//   未结清余额   = P − W − R
//   当前可冲抵   = P − W − R − H − F
//   本次补付     = E − O
//   O ≤ E，且 O ≤ 本单可用额度
//   本单可用额度 = 当前可冲抵余额 + 本单有效占用(H)
//   上述余额和占用保持非负；同一金额不能同时记为核销和还款；
//   实际核销同步释放对应占用，不能再次扣减本单预留额。
// 三件必须做对的事
//   1. 「按批准金额核销」——E 取审批结果，不取申请金额，也不取票面金额；
//      票面 600、制度限额 500、批准 500 时，核销的是 500。
//   2. 「保留原费用关联」——adv_writeoff 只记 biz_no / expense_item_no 指针，
//      绝不新建费用行；核销入口与普通报销入口共用同一条 biz_expense_item，
//      否则同一笔费用会被统计两次（第十二章「不得重复生成费用」）。
//   3. 「同步释放占用」——本单的 H 在核销时转 CONFIRMED。视图 v_adv_balance 的 H
//      只汇总 occ_status='OCCUPIED' 的行，因此转 CONFIRMED 后这一行自动退出 H，
//      预留额度回到可冲抵池；未被 O 用完的差额也一并退出，不会二次扣减。
// 语义分层（第十章交接约定）
//   QUERY   listWriteoffs / getWriteoff / listOffsetOccupations   只读
//   PREVIEW preview                                              只读，可在页面反复调
//   OCCUPY  occupyOffset / releaseOffset                         建立/释放 H
//   CONFIRM confirm / markPayment / retryPayment / reverse        改变 W 与预算已使用
//   预审阶段只允许调 QUERY 与 PREVIEW；调 OCCUPY/CONFIRM 即视为正式提交。

import { guarded } from '../db/database.js';
import {
  assertVersion,
  conditionalUpdate,
  idempotent,
  nextBizNo,
  withReadTransaction,
  writeOpLog,
} from '../db/tx.js';
import { AppError, ConflictError, NotFoundError, StateError } from '../domain/errors.js';
import {
  exposeMoney,
  formatCents,
  formatCentsDisplay,
  parseMoneyToCents,
} from '../domain/money.js';
import { OP_SEMANTICS, assertTransition, evaluateSettlement } from '../domain/dict.js';
import { planOffset, validateWriteoff } from '../domain/balance.js';
import {
  mergeVerdicts,
  missingInfo,
  needReview,
  notSatisfied,
  pass,
  undetermined,
} from '../domain/verdict.js';
import {
  QueryBuilder,
  enforcePolicy,
  hasMoneyInput,
  normalizePage,
  readMoneyCents,
  resolveOperator,
  row,
  rows,
  writeTx,
  yuanToCentsFilter,
} from '../service/common.js';
import {
  confirmInTx,
  forecast as forecastBudget,
  reverseConfirmInTx,
} from '../service/budgetSvc.js';
import { getBalance } from '../service/match.js';
import { nowIso } from '../config.js';

/** 接口语义声明，供 A/B/D 与文档统一引用。 */
export const SEMANTICS = Object.freeze({
  listWriteoffs: OP_SEMANTICS.QUERY,
  getWriteoff: OP_SEMANTICS.QUERY,
  listOffsetOccupations: OP_SEMANTICS.QUERY,
  preview: OP_SEMANTICS.PREVIEW,
  occupyOffset: OP_SEMANTICS.OCCUPY,
  releaseOffset: OP_SEMANTICS.OCCUPY,
  confirm: OP_SEMANTICS.CONFIRM,
  markPayment: OP_SEMANTICS.CONFIRM,
  retryPayment: OP_SEMANTICS.CONFIRM,
  reverse: OP_SEMANTICS.CONFIRM,
});

/** 核销台账列（带 m./op. 前缀，供列表与详情共用同一份 SELECT）。 */
const WO_COLUMNS = `w.wo_id, w.wo_no, w.matter_no, w.biz_type, w.biz_no, w.biz_version,
       w.expense_item_no, w.expense_approved_cents, w.offset_cents, w.supplement_cents,
       w.src_offset_occ_no, w.wo_status, w.reverse_reason, w.payment_status,
       w.payment_no, w.payment_at, w.operator_emp_id, w.wo_at, w.version, w.updated_at,
       m.matter_title, COALESCE(m.owner_emp_no,r.owner_emp_no) AS owner_emp_no,
       COALESCE(m.owner_name,r.owner_name) AS owner_name,
       COALESCE(m.dept_code,r.dept_code) AS dept_code, m.matter_status,
       op.emp_name AS operator_name`;

const WO_FROM = `FROM adv_writeoff w
       LEFT JOIN adv_matter m ON m.matter_no = w.matter_no
       LEFT JOIN biz_reimburse r ON r.rb_no = w.biz_no
       LEFT JOIN sys_employee op ON op.emp_id = w.operator_emp_id`;

/** 冲抵占用（H）台账列。 */
const H_COLUMNS = `o.occ_id, o.occ_no, o.matter_no, o.biz_type, o.biz_no, o.biz_version,
       o.amount_cents, o.confirmed_cents, o.occ_status, o.created_at, o.updated_at, o.version,
       m.matter_title, m.owner_emp_no, m.owner_name, m.dept_code,
       (o.amount_cents - o.confirmed_cents) AS effective_cents`;

const H_FROM = `FROM adv_offset_occupation o
       JOIN adv_matter m ON m.matter_no = o.matter_no`;

/** 核销允许的报销单来源状态：只有审批通过（含部分执行）的单才能核销。 */
const WO_SOURCE_STATUS = new Set(['APPROVED', 'PART_EXECUTED']);

// 一、查询（QUERY）

/**
 * P11 核销及差额结算台账：组合查询 + 分页。
 *
 * 支持的查询条件（课程「管理类模块」硬要求：≥3 项，且含文本与下拉）：
 *   文本：woKeyword（核销单号或报销单号）、matterKeyword（事项号或标题）、
 *         ownerKeyword（归属人工号或姓名）、paymentNoKeyword（付款单号）
 *   下拉：bizType、woStatus、paymentStatus、deptCode
 *   数值：supplementMin/supplementMax、offsetMin/offsetMax（元）
 *   日期：woFrom/woTo（核销日期区间）
 * 共 14 个条件，其中文本 4 项、下拉 4 项、数值 4 项、日期 2 项。
 *
 * @param {object} filter
 * @param {{page?:number|string, pageSize?:number|string}} pageOpt
 */
export function listWriteoffs(filter = {}, pageOpt = {}) {
  try {
    return guarded(() => withReadTransaction((db) => {
      const qb = new QueryBuilder(`SELECT ${WO_COLUMNS} ${WO_FROM}`,
        { countSql: `SELECT COUNT(*) AS total ${WO_FROM}` });

      qb.eq('COALESCE(m.owner_emp_id,r.owner_emp_id)', filter.ownerEmpId);
      qb.likeAny(['w.wo_no', 'w.biz_no'], filter.woKeyword);
      qb.likeAny(['w.matter_no', 'm.matter_title'], filter.matterKeyword);
      qb.likeAny(['COALESCE(m.owner_emp_no,r.owner_emp_no)', 'COALESCE(m.owner_name,r.owner_name)'], filter.ownerKeyword);
      qb.like('w.payment_no', filter.paymentNoKeyword);
      qb.eq('w.biz_type', filter.bizType);
      qb.eq('w.wo_status', filter.woStatus);
      qb.eq('w.payment_status', filter.paymentStatus);
      qb.eq('COALESCE(m.dept_code,r.dept_code)', filter.deptCode);

      if (filter.supplementMin !== undefined && filter.supplementMin !== '') {
        qb.gte('w.supplement_cents', yuanToCentsFilter(filter.supplementMin, '补付下限'), '补付下限');
      }
      if (filter.supplementMax !== undefined && filter.supplementMax !== '') {
        qb.lte('w.supplement_cents', yuanToCentsFilter(filter.supplementMax, '补付上限'), '补付上限');
      }
      if (filter.offsetMin !== undefined && filter.offsetMin !== '') {
        qb.gte('w.offset_cents', yuanToCentsFilter(filter.offsetMin, '冲抵下限'), '冲抵下限');
      }
      if (filter.offsetMax !== undefined && filter.offsetMax !== '') {
        qb.lte('w.offset_cents', yuanToCentsFilter(filter.offsetMax, '冲抵上限'), '冲抵上限');
      }
      // 日期区间：wo_at 是 ISO-8601 文本，取前 10 位做字符串比较即可，
      // 不依赖 SQLite 的 DATE() 对「带毫秒 + Z」格式的解析细节。
      if (filter.woFrom) qb.raw('substr(w.wo_at,1,10) >= ?', [String(filter.woFrom).trim()]);
      if (filter.woTo) qb.raw('substr(w.wo_at,1,10) <= ?', [String(filter.woTo).trim()]);

      qb.order('ORDER BY w.wo_no ASC');
      const res = qb.page(db, normalizePage(pageOpt));
      res.items = res.items.map(decorateWriteoff);
      res.ok = true;
      res.echo = echoWriteoffFilters(filter);
      return res;
    }), '核销台账查询');
  } catch (e) {
    const r = undeterminedWriteoff(e, '核销台账查询');
    return { ...r, items: [], pagination: null, echo: echoWriteoffFilters(filter) };
  }
}

/**
 * 核销单详情：核销行 + 事项余额 + 原报销单与费用明细 + 冲抵占用 + 预算占用 + 处理日志。
 * 全部在同一个只读事务内取快照（第十九章：分别读取，但必须是同一时点）。
 *
 * @param {string} woNo
 */
export function getWriteoff(woNo) {
  if (!woNo || String(woNo).trim() === '') {
    return { ok: false, data: null, verdict: missingInfo('缺少核销单号 woNo') };
  }
  try {
    return guarded(() => withReadTransaction((db) => {
      const no = String(woNo).trim();
      const w = row(db.prepare(`SELECT ${WO_COLUMNS} ${WO_FROM} WHERE w.wo_no = ?`).get(no));
      if (!w) {
        return { ok: false, data: null,
          verdict: notSatisfied(`核销单 ${woNo} 不存在`, { woNo }) };
      }
      const balance = w.matterNo ? getBalance(w.matterNo) : { data: null, verdict: pass('无关联事项，不涉及备用金') };
      const reimburse = exposeMoney(row(db.prepare(
        `SELECT * FROM biz_reimburse WHERE rb_no = ?`).get(w.bizNo)));
      const items = exposeMoney(rows(db.prepare(
        `SELECT * FROM biz_expense_item WHERE rb_no = ? ORDER BY item_no`).all(w.bizNo)));
      const offsetOcc = exposeMoney(rows(db.prepare(
        `SELECT ${H_COLUMNS} ${H_FROM} WHERE o.biz_no = ? ORDER BY o.occ_no`).all(w.bizNo)));
      const budgetOcc = exposeMoney(rows(db.prepare(
        `SELECT o.*, b.budget_code FROM bud_occupation o
           JOIN bud_budget b ON b.budget_id = o.budget_id
          WHERE o.biz_no = ? ORDER BY o.occ_no`).all(w.bizNo)));
      const assignments = exposeMoney(rows(db.prepare(
        `SELECT * FROM bud_occ_assignment WHERE dst_biz_no = ? ORDER BY assign_no`).all(w.bizNo)));
      // 处理轨迹要覆盖三张单：核销单本身、来源报销单、以及冲抵占用（H）。
      // OFFSET_OCCUPY / OFFSET_RELEASE 两条日志挂在 occ_no 上（谁开单谁留痕），
      // 不带进来就看不到「这笔核销冲抵的额度是什么时候被谁预留的」，
      // 而核销冲正要把 H 复原，复原得对不对正需要这两条日志作对照。
      const logs = exposeMoney(rows(db.prepare(
        `SELECT l.*, e.emp_name AS operator_name FROM sys_op_log l
           LEFT JOIN sys_employee e ON e.emp_id = l.operator_emp_id
          WHERE l.biz_no IN (?, ?)
             OR (l.biz_type='WRITEOFF' AND l.biz_no IN
                   (SELECT occ_no FROM adv_offset_occupation WHERE biz_no = ?))
          ORDER BY l.log_id`).all(w.woNo, w.bizNo, w.bizNo)));
      return {
        ok: true,
        verdict: writeoffVerdict(w),
        data: {
          writeoff: decorateWriteoff(w),
          balance: balance.data,
          balanceVerdict: balance.verdict,
          reimburse,
          expenseItems: items,
          offsetOccupations: offsetOcc,
          budgetOccupations: budgetOcc,
          budgetAssignments: assignments,
          opLogs: logs,
          formula: '本次补付 = E − O；E 为批准金额，O = min(E, 当前可冲抵 + 本单有效占用)',
          readAt: nowIso(),
        },
      };
    }), '核销单详情');
  } catch (e) {
    return undeterminedWriteoff(e, '核销单详情');
  }
}

/**
 * 冲抵占用（H）台账：这份额度被哪张费用单预留了、还剩多少没转核销。
 * P11 与 P09 共用；也是排查「可冲抵为 0」时的第一手证据。
 *
 * @param {object} filter matterNo / bizNo / occStatus / ownerKeyword / bizType
 */
export function listOffsetOccupations(filter = {}) {
  try {
    return guarded(() => withReadTransaction((db) => {
      const qb = new QueryBuilder(`SELECT ${H_COLUMNS} ${H_FROM}`,
        { countSql: `SELECT COUNT(*) AS total ${H_FROM}` });
      qb.eq('o.matter_no', filter.matterNo);
      qb.eq('o.biz_no', filter.bizNo);
      qb.eq('o.biz_type', filter.bizType);
      qb.eq('o.occ_status', filter.occStatus);
      qb.likeAny(['m.owner_emp_no', 'm.owner_name', 'o.occ_no'], filter.ownerKeyword);
      qb.order('ORDER BY o.occ_no ASC');
      const list = qb.all(db).map((o) => ({
        ...exposeMoney(o),
        effective: formatCents(o.effectiveCents),
        note: o.occStatus === 'OCCUPIED'
          ? `在途预留 ${formatCentsDisplay(o.effectiveCents)}，尚未转核销`
          : (o.occStatus === 'CONFIRMED'
            ? `已转核销 ${formatCentsDisplay(o.confirmedCents)}，剩余额度已退回可冲抵池`
            : '已释放，不再占用可冲抵余额'),
      }));
      return { ok: true, count: list.length, data: list, readAt: nowIso(),
        verdict: pass(`查询到 ${list.length} 条冲抵占用记录`, { count: list.length }) };
    }), '冲抵占用台账查询');
  } catch (e) {
    const r = undeterminedWriteoff(e, '冲抵占用台账查询');
    return { ...r, count: 0, data: [] };
  }
}

// 二、测算（PREVIEW）：只读，可在 P11 页面反复调用，不落任何占用

/**
 * 批准金额 E 是否由调用方显式给出。
 * 给出时用调用方的值（单位由字段名决定：expenseApprovedCents 按分、
 * expenseApproved 按元，统一交给 common.readMoneyCents 解析）；
 * 没给出时回落到报销单自身的批准金额——核销按批准金额计算，
 * 不能用申请金额或票面金额代替。
 */
function hasExplicitE(p) {
  return hasMoneyInput(p, 'expenseApprovedCents', 'expenseApproved');
}

/**
 * 核销与差额结算测算。
 *
 * 与 match.forecastSettlement 的区别：那个只算备用金侧；本函数把
 * 「备用金冲抵 + 补付 + 预算覆盖 + 结清影响」四块拼成一张 P11 能直接渲染的清单，
 * 并且额外给出「本单是否已存在生效核销」的硬判断（重复核销必须当场拦住）。
 *
 * @param {object} p
 * @param {string} p.bizNo                 报销单号（必填，E 与事项都从单据带出）
 * @param {string} [p.bizType]             DAILY / TRAVEL，缺省取单据业务类别
 * @param {string} [p.matterNo]            缺省取单据关联事项
 * @param {number|string} [p.expenseApprovedCents] 覆盖 E，整数「分」（默认取单据批准金额）
 * @param {number|string} [p.expenseApproved]      覆盖 E，「元」（最多两位小数）；
 *        两者给一个即可，同时给时以 expenseApprovedCents 为准。单位由字段名决定，
 *        不做猜测：名为 *Cents 的一律按分，绝不 ×100（见 common.readMoneyCents）。
 * @returns {{ok:boolean, verdict:object, data:object|null}}
 */
export function preview(p) {
  try {
    return guarded(() => withReadTransaction((db) => {
      if (!p?.bizNo || String(p.bizNo).trim() === '') {
        return { ok: false, data: null, verdict: missingInfo('缺少报销单号 bizNo，无法测算核销与补付') };
      }
      const rb = row(db.prepare('SELECT * FROM biz_reimburse WHERE rb_no = ?')
        .get(String(p.bizNo).trim()));
      if (!rb) {
        return { ok: false, data: null,
          verdict: notSatisfied(`报销单 ${p.bizNo} 不存在，无法测算核销`, { bizNo: p.bizNo }) };
      }
      const bizType = String(p.bizType ?? rb.bizCategory).trim();
      const matterNo = String(p.matterNo ?? rb.matterNo ?? '').trim();
      if(rb.ownerModule==='A'&&!rb.matterNo&&matterNo)
        throw new StateError('本单无关联事项，不能使用其他事项的备用金', {bizNo:rb.rbNo}, 'MATTER_MISMATCH');
      const E = hasExplicitE(p)
        ? readMoneyCents(p, 'expenseApprovedCents', 'expenseApproved', '批准金额 E')
        : (rb.amountApprovedCents ?? null);

      const checks = [];

      // 检查 1：单据状态
      checks.push(WO_SOURCE_STATUS.has(rb.rbStatus)
        ? { item: '报销单状态', ...pass(
            `报销单 ${rb.rbNo} 状态 ${rb.rbStatus}，审批已通过，可以核销`,
            { rbStatus: rb.rbStatus }) }
        : { item: '报销单状态', ...notSatisfied(
            `报销单 ${rb.rbNo} 状态为 ${rb.rbStatus}，尚未审批通过；` +
            `预审通过不等于审批通过，未批准不得核销`,
            { rbStatus: rb.rbStatus, allowed: [...WO_SOURCE_STATUS] }) });

      // 检查 2：批准金额 E
      checks.push(E === null
        ? { item: '批准金额 E', ...missingInfo(
            `报销单 ${rb.rbNo} 没有批准金额；核销按批准金额计算，不能按申请金额 ` +
            `${formatCentsDisplay(rb.amountAppliedCents)} 代替`,
            { amountAppliedCents: rb.amountAppliedCents }) }
        : { item: '批准金额 E', ...pass(`批准金额 E = ${formatCentsDisplay(E)}`,
            { expenseApprovedCents: E }) });

      // 检查 3：事项关联
      checks.push(!matterNo && !(rb.ownerModule==='A' && bizType==='DAILY')
        ? { item: '业务事项关联', ...missingInfo(
            `报销单 ${rb.rbNo} 未关联业务事项，无法匹配备用金；` +
            `其他事项的余额不得挪用于本单`, { matterNo: null }) }
        : { item: '业务事项关联', ...pass(matterNo?`关联业务事项 ${matterNo}`:'无关联事项，不冲抵备用金', { matterNo: matterNo||null }) });

      // 检查 4：是否已存在生效核销（同一费用单至多一条 EFFECTIVE）
      const existed = row(db.prepare(
        `SELECT wo_no, offset_cents, supplement_cents, wo_at FROM adv_writeoff
          WHERE biz_type = ? AND biz_no = ? AND wo_status = 'EFFECTIVE'`).get(bizType, rb.rbNo));
      checks.push(existed
        ? { item: '重复核销', ...notSatisfied(
            `报销单 ${rb.rbNo} 已存在生效核销 ${existed.woNo}` +
            `（冲抵 ${formatCentsDisplay(existed.offsetCents)}、补付 ` +
            `${formatCentsDisplay(existed.supplementCents)}）；` +
            `同一笔费用不得核销两次，如需更正请对原核销单做冲正`,
            { woNo: existed.woNo, woAt: existed.woAt }) }
        : { item: '重复核销', ...pass(`报销单 ${rb.rbNo} 尚无生效核销记录`, { exists: false }) });

      // 检查 5：备用金余额与冲抵测算
      let plan = null;
      let balanceData = null;
      if(!matterNo && rb.ownerModule==='A' && bizType==='DAILY' && E!==null){
        plan=planOffset({expenseApprovedCents:E,...mustBalance(db,null),ownOccupationCents:0});
      }
      if (matterNo && E !== null) {
        const b = row(db.prepare(
          `SELECT disbursed_cents, writeoff_cents, repaid_cents, offset_occ_cents,
                  repay_freeze_cents, open_recon_cnt, unsettled_cents, offsettable_cents
             FROM v_adv_balance WHERE matter_no = ?`).get(matterNo));
        if (!b) {
          checks.push({ item: '备用金余额', ...notSatisfied(
            `事项 ${matterNo} 在备用金台账中不存在`, { matterNo }) });
        } else {
          balanceData = b;
          const bal = getBalance(matterNo);
          checks.push({ item: '备用金余额', ...bal.verdict });
          const own = db.prepare(
            `SELECT COALESCE(SUM(amount_cents - confirmed_cents),0) AS c
               FROM adv_offset_occupation
              WHERE matter_no = ? AND biz_type = ? AND biz_no = ? AND occ_status = 'OCCUPIED'`)
            .get(matterNo, bizType, rb.rbNo).c;
          plan = planOffset({
            expenseApprovedCents: E,
            disbursedCents: b.disbursedCents, writeoffCents: b.writeoffCents,
            repaidCents: b.repaidCents, offsetOccCents: b.offsetOccCents,
            repayFreezeCents: b.repayFreezeCents, ownOccupationCents: own,
          });
          checks.push({ item: '冲抵与补付测算', ...plan.verdict });
        }
      }

      // 检查 6：预算覆盖（第十章：预算覆盖的是费用全额，不是补付部分）
      const budgetPanel = matterNo || rb.budgetId
        ? forecastBudget({ budgetId:rb.budgetId, matterNo: matterNo||null, bizType, bizNo: rb.rbNo, expenseCents: E ?? rb.amountAppliedCents })
        : { ok: false, data: null, verdict: missingInfo('未关联事项，无法测算预算影响') };
      checks.push({ item: '预算覆盖', ...budgetPanel.verdict });

      // 核销后的结清影响（给人看「这一笔做完，事项还差什么才能结清」）
      let afterSettlement = null;
      if (plan && balanceData) {
        const ownConfirmed = Math.min(plan.O, Math.max(0, balanceData.offsetOccCents));
        const unsettledAfter = balanceData.disbursedCents
          - (balanceData.writeoffCents + plan.O) - balanceData.repaidCents;
        afterSettlement = evaluateSettlement({
          unsettledCents: unsettledAfter,
          // H 的减少量以「本单自己的在途占用被转核销」为限，别人单的占用不动
          offsetOccCents: Math.max(0, balanceData.offsetOccCents - ownConfirmed),
          repayFreezeCents: balanceData.repayFreezeCents,
          openReconCnt: balanceData.openReconCnt,
        });
      }

      const overall = mergeVerdicts(checks,
        `报销单 ${rb.rbNo} 可以核销：冲抵 ${formatCentsDisplay(plan?.O ?? 0)}，` +
        `补付 ${formatCentsDisplay(plan?.supplementCents ?? 0)}`);

      return {
        ok: true,
        verdict: overall,
        data: {
          bizNo: rb.rbNo,
          bizType,
          matterNo: matterNo || null,
          rbStatus: rb.rbStatus,
          amountAppliedCents: rb.amountAppliedCents,
          amountApplied: formatCents(rb.amountAppliedCents),
          expenseApprovedCents: E,
          expenseApproved: E === null ? null : formatCents(E),
          balance: balanceData ? exposeMoney(balanceData) : null,
          offsetPlan: plan ? {
            offsetCents: plan.O, offset: formatCents(plan.O),
            supplementCents: plan.supplementCents, supplement: formatCents(plan.supplementCents),
            unsettledCents: plan.unsettledCents, unsettled: formatCents(plan.unsettledCents),
            offsettableCents: plan.offsettableCents, offsettable: formatCents(plan.offsettableCents),
            ownOccupationCents: plan.ownOccupationCents,
            ownOccupation: formatCents(plan.ownOccupationCents),
            docQuotaCents: plan.docQuotaCents, docQuota: formatCents(plan.docQuotaCents),
            mode: plan.mode,
          } : null,
          alreadyEffective: existed ? { exists: true, woNo: existed.woNo } : { exists: false, woNo: null },
          budget: budgetPanel.data,
          budgetVerdict: budgetPanel.verdict,
          afterSettlement,
          checks,
          rbVersion: rb.version,
          semantics: OP_SEMANTICS.PREVIEW,
          note: '测算不落库；正式核销会在写事务中重新读取余额、占用与预算后重算',
          readAt: nowIso(),
        },
      };
    }), '核销测算');
  } catch (e) {
    return undeterminedWriteoff(e, '核销测算');
  }
}

// 三、冲抵占用（OCCUPY）：建立 / 释放 H

/**
 * 建立冲抵占用 H（OCCUPY）。
 * 由 A/B 在费用单「正式提交成功」后调用；预审阶段调用属于误用（见 SEMANTICS）。
 *
 * 关键口径：
 *   · 预留额不得超过「当前可冲抵」，超出即拒绝——不得任意扣减别人的余额（第七章）；
 *   · 同一费用单在同一事项下至多一条在途占用，由唯一索引 ux_advocc_active 兜底，
 *     并发下第二个事务会撞索引，这里把 UNIQUE 冲突翻译成 OFFSET_ALREADY_OCCUPIED，
 *     而不是让它冒泡成「数据库不可用」。
 *
 * @param {object} p
 * @param {string} p.loginEmpNo
 * @param {string} p.idemKey
 * @param {string} p.bizNo
 * @param {string} [p.bizType]
 * @param {string} [p.matterNo]
 * @param {number|string} [p.amountCents] 预留额，整数「分」；缺省取测算出的 O
 * @param {number|string} [p.amount]      预留额，「元」（最多两位小数）；
 *        单位由字段名决定，*Cents 一律按分、绝不 ×100（见 common.readMoneyCents）
 * @param {number} [p.bizVersion]
 */
export function occupyOffset(p) {
  const operator = guarded(() => resolveOperator(p.loginEmpNo), '身份解析');
  enforcePolicy({ operator, operationKind: 'OCCUPY', action: '建立备用金冲抵占用' });
  if (!p.idemKey) {
    throw new AppError('建立冲抵占用必须携带幂等键 idemKey（重复提交不得产生两笔占用）',
      'IDEM_KEY_REQUIRED', { httpStatus: 400 });
  }
  if (!p.bizNo) throw new AppError('缺少报销单号 bizNo', 'FIELD_REQUIRED', { httpStatus: 400 });

  const { result, replayed, resultCode } = writeTx((db) => idempotent(db,
    { key: p.idemKey, scope: 'ADV_OCC_OFFSET',
      payload: { bizNo: p.bizNo, bizType: p.bizType ?? null, amount: p.amountCents ?? p.amount ?? null } },
    () => {
      const rb = loadReimburse(db, p.bizNo);
      const bizType = String(p.bizType ?? rb.bizCategory).trim();
      if (bizType !== 'DAILY' && bizType !== 'TRAVEL') {
        throw new AppError(`冲抵占用的业务类别只允许 DAILY / TRAVEL，收到「${bizType}」`,
          'FIELD_INVALID', { httpStatus: 400, detail: { bizType } });
      }
      const matterNo = String(p.matterNo ?? rb.matterNo ?? '').trim();
      if(rb.ownerModule==='A'&&!rb.matterNo&&matterNo)
        throw new StateError('本单无关联事项，不能使用其他事项的备用金', {bizNo:rb.rbNo}, 'MATTER_MISMATCH');
      if (!matterNo) {
        throw new StateError(`报销单 ${rb.rbNo} 未关联业务事项，无法建立备用金冲抵占用；` +
          `不得改用其他事项的余额`, { bizNo: rb.rbNo }, 'MATTER_REQUIRED');
      }
      const bal = mustBalance(db, matterNo);

      // 本单已有的在途占用：直接回放，不叠加第二笔
      const own = row(db.prepare(
        `SELECT occ_no, amount_cents, confirmed_cents, version FROM adv_offset_occupation
          WHERE matter_no = ? AND biz_type = ? AND biz_no = ? AND occ_status = 'OCCUPIED'`)
        .get(matterNo, bizType, rb.rbNo));

      const requested = hasMoneyInput(p, 'amountCents', 'amount')
        ? readMoneyCents(p, 'amountCents', 'amount', '冲抵占用金额')
        : null;
      let amount;
      if (requested === null) {
        // 未指定金额时按测算结果预留：O = min(E, 本单可用额度)
        const E = rb.amountApprovedCents;
        if (E === null) {
          throw new StateError(`报销单 ${rb.rbNo} 尚未审批，没有批准金额，无法确定应预留的冲抵额度；` +
            `预审阶段不应建立任何资金占用`, { rbStatus: rb.rbStatus }, 'APPROVAL_REQUIRED');
        }
        amount = planOffset({
          expenseApprovedCents: E,
          disbursedCents: bal.disbursedCents, writeoffCents: bal.writeoffCents,
          repaidCents: bal.repaidCents, offsetOccCents: bal.offsetOccCents,
          repayFreezeCents: bal.repayFreezeCents,
          ownOccupationCents: own ? own.amountCents - own.confirmedCents : 0,
        }).O;
      } else {
        amount = requested;
      }

      if (own) {
        if (own.amountCents - own.confirmedCents === amount) {
          return { occNo: own.occNo, matterNo, bizType, bizNo: rb.rbNo,
            amountCents: amount, amount: formatCents(amount),
            alreadyOccupied: true,
            offsettableBeforeCents: bal.offsettableCents,
            offsettableBefore: formatCents(bal.offsettableCents),
            offsettableAfterCents: bal.offsettableCents,
            offsettableAfter: formatCents(bal.offsettableCents),
            semantics: OP_SEMANTICS.OCCUPY, at: nowIso() };
        }
        throw new ConflictError(
          `报销单 ${rb.rbNo} 在事项 ${matterNo} 下已有在途冲抵占用 ${own.occNo}` +
          `（${formatCentsDisplay(own.amountCents - own.confirmedCents)}）；` +
          `如需改额请先释放原占用，不得叠加第二笔`,
          { occNo: own.occNo, existingCents: own.amountCents - own.confirmedCents, requestedCents: amount },
          'OFFSET_ALREADY_OCCUPIED');
      }
      if (amount <= 0) {
        return { occNo: null, matterNo, bizType, bizNo: rb.rbNo, amountCents: 0, amount: '0.00',
          skipped: true,
          offsettableBeforeCents: bal.offsettableCents,
          offsettableBefore: formatCents(bal.offsettableCents),
          offsettableAfterCents: bal.offsettableCents,
          offsettableAfter: formatCents(bal.offsettableCents),
          reason: `事项 ${matterNo} 当前可冲抵余额为 ${formatCentsDisplay(bal.offsettableCents)}，` +
                  `本单无可预留额度，全额进入补付`,
          semantics: OP_SEMANTICS.OCCUPY, at: nowIso() };
      }
      if (amount > bal.offsettableCents) {
        throw new StateError(
          `拟预留冲抵 ${formatCentsDisplay(amount)} 超过事项 ${matterNo} 当前可冲抵 ` +
          `${formatCentsDisplay(bal.offsettableCents)}；` +
          `不得从其他事项或其他人的余额中扣减，超出部分应作为补付处理`,
          { matterNo, requestedCents: amount, offsettableCents: bal.offsettableCents },
          'OFFSET_INSUFFICIENT');
      }

      const at = nowIso();
      const occNo = nextBizNo(db, { table: 'adv_offset_occupation', column: 'occ_no', prefix: 'OCC-H', pad: 3 });
      try {
        db.prepare(`INSERT INTO adv_offset_occupation
            (occ_no, matter_no, biz_type, biz_no, biz_version, amount_cents,
             confirmed_cents, occ_status, idem_key, created_at, updated_at, version)
            VALUES (?,?,?,?,?,?,0,'OCCUPIED',?,?,?,0)`)
          .run(occNo, matterNo, bizType, rb.rbNo, p.bizVersion ?? rb.version, amount, p.idemKey, at, at);
      } catch (e) {
        // ux_advocc_active 唯一索引：并发下第二个事务在这里失败，
        // 这是「预期的竞争结果」，不是数据库故障，必须给业务错误码。
        if (String(e?.message ?? '').includes('UNIQUE')) {
          throw new ConflictError(
            `报销单 ${rb.rbNo} 在事项 ${matterNo} 下的冲抵占用已被另一个请求建立，` +
            `本次全部回滚，请刷新后重试`,
            { matterNo, bizNo: rb.rbNo, index: 'ux_advocc_active' }, 'OFFSET_ALREADY_OCCUPIED');
        }
        throw e;
      }
      writeOpLog(db, {
        bizType: 'WRITEOFF', bizNo: occNo, action: 'OFFSET_OCCUPY',
        operatorEmpId: operator.empId, operatorAccount: operator.empNo,
        beforeStatus: null, afterStatus: 'OCCUPIED', objVersion: 0,
        amountCents: amount, idemKey: p.idemKey, result: 'SUCCESS',
        reason: `为报销单 ${rb.rbNo} 预留事项 ${matterNo} 的冲抵额度 ${amount} 分`, at,
      });
      return { occNo, matterNo, bizType, bizNo: rb.rbNo,
        amountCents: amount, amount: formatCents(amount),
        alreadyOccupied: false,
        offsettableBeforeCents: bal.offsettableCents,
        offsettableBefore: formatCents(bal.offsettableCents),
        offsettableAfterCents: bal.offsettableCents - amount,
        offsettableAfter: formatCents(bal.offsettableCents - amount),
        semantics: OP_SEMANTICS.OCCUPY, at };
    }), { name: 'sp_adv_occupy_offset' });

  return { ok: true, replayed, resultCode, data: result,
    verdict: pass(replayed
      ? `幂等重放：冲抵占用 ${result.occNo ?? '（无）'} 已于首次请求建立，未产生第二笔占用`
      : (result.occNo
        ? `已为报销单 ${result.bizNo} 预留冲抵额度 ${formatCentsDisplay(result.amountCents)}，` +
          `事项可冲抵余额由 ${formatCentsDisplay(result.offsettableBeforeCents)} 变为 ` +
          `${formatCentsDisplay(result.offsettableAfterCents)}`
        : result.reason),
      { occNo: result.occNo ?? null, replayed }) };
}

/**
 * 释放冲抵占用 H（OCCUPY 的反向动作）。
 * 触发场景：费用单退回补正、撤回、驳回、作废（第九章：释放本单占用）。
 * 已 CONFIRMED（已转核销）的占用不可释放——那是既成事实，只能走核销冲正。
 *
 * @param {object} p loginEmpNo / idemKey / bizNo / bizType? / matterNo? / reason? / version?
 */
export function releaseOffset(p) {
  const operator = guarded(() => resolveOperator(p.loginEmpNo), '身份解析');
  enforcePolicy({ operator, operationKind: 'RELEASE', action: '释放备用金冲抵占用' });
  if (!p.idemKey) {
    throw new AppError('释放冲抵占用必须携带幂等键 idemKey', 'IDEM_KEY_REQUIRED', { httpStatus: 400 });
  }
  const { result, replayed, resultCode } = writeTx((db) => idempotent(db,
    { key: p.idemKey, scope: 'ADV_RELEASE_OFFSET',
      payload: { bizNo: p.bizNo, bizType: p.bizType ?? null, reason: p.reason ?? null } },
    () => {
      const bizNo = String(p.bizNo ?? '').trim();
      if (!bizNo) throw new AppError('缺少报销单号 bizNo', 'FIELD_REQUIRED', { httpStatus: 400 });
      const occ = row(db.prepare(
        `SELECT occ_id, occ_no, matter_no, biz_type, biz_no, amount_cents, confirmed_cents,
                occ_status, version
           FROM adv_offset_occupation WHERE biz_no = ? AND occ_status = 'OCCUPIED'`).get(bizNo));
      if (!occ) {
        return { released: false, occNo: null, bizNo, releaseCents: 0, release: '0.00',
          reason: `报销单 ${bizNo} 没有在途冲抵占用，无需释放`,
          semantics: OP_SEMANTICS.OCCUPY, at: nowIso() };
      }
      assertTransition('ADV_OCC_STATUS', occ.occStatus, 'RELEASED', occ.occNo);
      const at = nowIso();
      conditionalUpdate(db,
        `UPDATE adv_offset_occupation
            SET occ_status = 'RELEASED', version = version + 1, updated_at = ?
          WHERE occ_id = ? AND version = ?`,
        [at, occ.occId, occ.version], { what: `冲抵占用 ${occ.occNo}` });
      writeOpLog(db, {
        bizType: 'WRITEOFF', bizNo: occ.occNo, action: 'OFFSET_RELEASE',
        operatorEmpId: operator.empId, operatorAccount: operator.empNo,
        beforeStatus: occ.occStatus, afterStatus: 'RELEASED', objVersion: occ.version + 1,
        amountCents: occ.amountCents - occ.confirmedCents, idemKey: p.idemKey, result: 'SUCCESS',
        reason: p.reason ?? `释放报销单 ${bizNo} 的冲抵占用，额度退回可冲抵池`, at,
      });
      return { released: true, occNo: occ.occNo, matterNo: occ.matterNo, bizNo,
        releaseCents: occ.amountCents - occ.confirmedCents,
        release: formatCents(occ.amountCents - occ.confirmedCents),
        reason: p.reason ?? null, version: occ.version + 1,
        semantics: OP_SEMANTICS.OCCUPY, at };
    }), { name: 'sp_adv_release_offset' });
  return { ok: true, replayed, resultCode, data: result,
    verdict: pass(result.released
      ? (replayed ? `幂等重放：冲抵占用 ${result.occNo} 已释放` : `已释放冲抵占用 ${result.occNo}（${formatCentsDisplay(result.releaseCents)}），额度退回可冲抵池`)
      : result.reason, { occNo: result.occNo, replayed }) };
}

// 四、正式核销（CONFIRM）

/**
 * 报销核销与差额结算（F13 的核心动作，CONFIRM 语义）。
 *
 * 一次核销在同一个写事务里做完五件事，任一失败整笔回滚：
 *   1. 写 adv_writeoff（E / O / 补付 = E − O，保留 biz_no 与 expense_item_no 关联）；
 *   2. 本单冲抵占用 H 转 CONFIRMED（同步释放预留额，不二次扣减）；
 *   3. 预算侧「预占转已使用」（调 F15 confirmInTx，覆盖费用全额而非补付部分）；
 *   4. 报销单状态推进到 PART_EXECUTED / EXECUTED；
 *   5. 写处理日志（第十八章：操作账号、时间、对象版本、前后状态、原因）。
 *
 * 金额一律在事务内重读后重算（第十七章第 2 步），绝不使用 preview 的结果。
 *
 * @param {object} p
 * @param {string} p.loginEmpNo   实际操作账号（X-Emp-No）
 * @param {string} p.idemKey      幂等键，必填
 * @param {string} p.bizNo        报销单号
 * @param {number} p.version      报销单版本号，必填（乐观锁）
 * @param {string} [p.bizType]
 * @param {string} [p.matterNo]
 * @param {string} [p.expenseItemNo]
 * @param {number|string} [p.expenseApprovedCents] 覆盖 E，整数「分」；缺省取单据批准金额
 * @param {number|string} [p.expenseApproved]      覆盖 E，「元」（最多两位小数）
 * @param {number|string} [p.offsetCents] 手工指定 O，整数「分」；缺省取事务内重算的 O
 * @param {number|string} [p.offset]      手工指定 O，「元」（最多两位小数）
 *        金额单位一律由字段名决定：*Cents 按分、无后缀按元，绝不 ×100 猜测。
 * @returns {{ok:boolean, replayed:boolean, data:object, verdict:object}}
 */
export function confirm(p) {
  const operator = guarded(() => resolveOperator(p.loginEmpNo), '身份解析');
  enforcePolicy({ operator, operationKind: 'WO_CONFIRM', action: '报销核销与差额结算' });
  if (!p.idemKey) {
    throw new AppError('核销必须携带幂等键 idemKey（重复提交不得产生两笔核销）',
      'IDEM_KEY_REQUIRED', { httpStatus: 400 });
  }
  if (!p.bizNo) throw new AppError('缺少报销单号 bizNo', 'FIELD_REQUIRED', { httpStatus: 400 });

  const { result, replayed, resultCode } = writeTx((db) => idempotent(db,
    { key: p.idemKey, scope: 'ADV_WRITEOFF',
      payload: { bizNo: p.bizNo, bizType: p.bizType ?? null,
        offset: p.offsetCents ?? p.offset ?? null, version: p.version ?? null } },
    () => {
      const rb = loadReimburse(db, p.bizNo);
      assertVersion(rb.version, p.version, `报销单 ${rb.rbNo}`);

      const bizType = String(p.bizType ?? rb.bizCategory).trim();
      if (bizType !== 'DAILY' && bizType !== 'TRAVEL') {
        throw new AppError(`核销的业务类别只允许 DAILY / TRAVEL，收到「${bizType}」`,
          'FIELD_INVALID', { httpStatus: 400, detail: { bizType } });
      }
      const matterNo = String(p.matterNo ?? rb.matterNo ?? '').trim() || null;
      if(rb.ownerModule==='A'&&!rb.matterNo&&matterNo)
        throw new StateError('本单无关联事项，不能使用其他事项的备用金', {bizNo:rb.rbNo}, 'MATTER_MISMATCH');
      if (!matterNo && !(rb.ownerModule==='A' && bizType==='DAILY')) {
        throw new StateError(`报销单 ${rb.rbNo} 未关联业务事项，无法用备用金冲抵；` +
          `其他事项的余额不得挪用于本单`, { bizNo: rb.rbNo }, 'MATTER_REQUIRED');
      }
      const E = hasExplicitE(p)
        ? readMoneyCents(p, 'expenseApprovedCents', 'expenseApproved', '批准金额 E')
        : rb.amountApprovedCents;
      if (E === null || E === undefined) {
        throw new StateError(
          `报销单 ${rb.rbNo} 没有批准金额（当前状态 ${rb.rbStatus}）；` +
          `核销按批准金额计算，不能按申请金额 ${formatCentsDisplay(rb.amountAppliedCents)} 或票面金额代替`,
          { rbStatus: rb.rbStatus, amountAppliedCents: rb.amountAppliedCents }, 'APPROVAL_REQUIRED');
      }
      if (E > rb.amountAppliedCents) {
        throw new StateError(
          `批准金额 ${formatCentsDisplay(E)} 超过申请金额 ${formatCentsDisplay(rb.amountAppliedCents)}；` +
          `审批环节不能直接加钱`,
          { expenseApprovedCents: E, amountAppliedCents: rb.amountAppliedCents });
      }

      // 同一费用单至多一条生效核销：先给业务错误码，唯一索引只是最后一道防线
      const existed = row(db.prepare(
        `SELECT wo_no FROM adv_writeoff WHERE biz_type = ? AND biz_no = ? AND wo_status = 'EFFECTIVE'`)
        .get(bizType, rb.rbNo));
      if (existed) {
        throw new StateError(
          `报销单 ${rb.rbNo} 已存在生效核销 ${existed.woNo}，同一笔费用不得核销两次；` +
          `如需更正请先对该核销单做冲正`,
          { bizNo: rb.rbNo, woNo: existed.woNo }, 'WO_ALREADY_EFFECTIVE');
      }

      // —— 事务内重读动态余额（第十七章第 2 步）——
      const bal = mustBalance(db, matterNo);
      const own = row(db.prepare(
        `SELECT occ_id, occ_no, amount_cents, confirmed_cents, occ_status, version
           FROM adv_offset_occupation
          WHERE matter_no = ? AND biz_type = ? AND biz_no = ? AND occ_status = 'OCCUPIED'`)
        .get(matterNo, bizType, rb.rbNo));
      const ownCents = own ? own.amountCents - own.confirmedCents : 0;

      const plan = planOffset({
        expenseApprovedCents: E,
        disbursedCents: bal.disbursedCents, writeoffCents: bal.writeoffCents,
        repaidCents: bal.repaidCents, offsetOccCents: bal.offsetOccCents,
        repayFreezeCents: bal.repayFreezeCents, ownOccupationCents: ownCents,
      });
      const O = hasMoneyInput(p, 'offsetCents', 'offset')
        ? readMoneyCents(p, 'offsetCents', 'offset', '冲抵金额 O')
        : plan.O;

      const check = validateWriteoff({
        expenseApprovedCents: E, offsetCents: O,
        disbursedCents: bal.disbursedCents, writeoffCents: bal.writeoffCents,
        repaidCents: bal.repaidCents, offsetOccCents: bal.offsetOccCents,
        repayFreezeCents: bal.repayFreezeCents, ownOccupationCents: ownCents,
      });
      if (!check.ok) {
        throw new StateError(`核销校验未通过：${check.errors.join('；')}`,
          { errors: check.errors, expenseApprovedCents: E, offsetCents: O,
            docQuotaCents: plan.docQuotaCents }, 'OFFSET_INVALID');
      }
      const supplementCents = E - O;

      // 报销单状态推进：补付为 0 → EXECUTED；仍有补付待付 → PART_EXECUTED
      const toRbStatus = supplementCents === 0 ? 'EXECUTED' : 'PART_EXECUTED';
      if (!WO_SOURCE_STATUS.has(rb.rbStatus)) {
        throw new StateError(
          `报销单 ${rb.rbNo} 状态为 ${rb.rbStatus}，不能核销；` +
          `只有审批通过（APPROVED / PART_EXECUTED）的单据才能核销，预审通过不算`,
          { rbStatus: rb.rbStatus, allowed: [...WO_SOURCE_STATUS] });
      }
      assertTransition('RB_STATUS', rb.rbStatus, toRbStatus, rb.rbNo);

      // 预算侧前置校验：这张单必须已经在正式提交时建立过预算预占（第十章）。
      // 缺预占就核销，会让费用进了账、预算却没扣，可用额度虚高。
      const matter = row(db.prepare(
        'SELECT matter_no, matter_title, budget_id, matter_status FROM adv_matter WHERE matter_no = ?')
        .get(matterNo));
      const bud = readBudgetCoverage(db, bizType, rb.rbNo);
      if ((matter?.budgetId || rb.budgetId || !matterNo) && bud.coveredCents < E) {
        throw new StateError(
          `报销单 ${rb.rbNo} 的预算覆盖不足：本次费用 ${formatCentsDisplay(E)}，` +
          `已建立预算预占 ${formatCentsDisplay(bud.coveredCents)}` +
          `（本单新增 ${formatCentsDisplay(bud.ownCents)} + 承接既有 ${formatCentsDisplay(bud.inheritedCents)}）；` +
          `预算覆盖的是费用全额而不是补付部分，请先完成正式提交建立预占`,
          { expenseCents: E, coveredCents: bud.coveredCents,
            ownCents: bud.ownCents, inheritedCents: bud.inheritedCents },
          'BUDGET_NOT_OCCUPIED');
      }

      const at = nowIso();
      const woNo = nextBizNo(db, { table: 'adv_writeoff', column: 'wo_no', prefix: 'WO2026' });
      // 原费用关联：核销是「按单据」做的（E 取单据批准金额），因此费用关联的主指针是
      // biz_no；expense_item_no 只在能唯一确定时填写——单据只有一条明细，或调用方明确指定。
      // 单据有多条明细却硬填第一条，会误导对账（看起来像只核销了那一条）。
      const itemList = rows(db.prepare(
        `SELECT item_no FROM biz_expense_item WHERE rb_no = ? ORDER BY item_no LIMIT 2`)
        .all(rb.rbNo));
      const expenseItemNo = p.expenseItemNo
        ?? (itemList.length === 1 ? itemList[0].itemNo : null);
      try {
        db.prepare(`INSERT INTO adv_writeoff
            (wo_no, matter_no, biz_type, biz_no, biz_version, expense_item_no,
             expense_approved_cents, offset_cents, supplement_cents, src_offset_occ_no,
             wo_status, payment_status, operator_emp_id, wo_at, idem_key,
             created_at, updated_at, version)
            VALUES (?,?,?,?,?,?,?,?,?,?,'EFFECTIVE','UNPAID',?,?,?,?,?,0)`)
          .run(woNo, matterNo, bizType, rb.rbNo, rb.version, expenseItemNo,
            E, O, supplementCents, own?.occNo ?? null,
            operator.empId, at, p.idemKey, at, at);
      } catch (e) {
        if (String(e?.message ?? '').includes('UNIQUE')) {
          throw new ConflictError(
            `报销单 ${rb.rbNo} 的核销已被另一个请求登记，本次全部回滚，请刷新后重试`,
            { bizNo: rb.rbNo, index: 'ux adv_writeoff.eff_biz_key' }, 'WO_ALREADY_EFFECTIVE');
        }
        throw e;
      }

      // 本单冲抵占用转 CONFIRMED：视图 H 只汇总 OCCUPIED 行，
      // 转状态即等于同步释放预留额，未被 O 用完的差额自动退回可冲抵池。
      let releasedFromOcc = 0;
      if (own) {
        const confirmedNow = Math.min(O, own.amountCents - own.confirmedCents);
        releasedFromOcc = own.amountCents - own.confirmedCents - confirmedNow;
        assertTransition('ADV_OCC_STATUS', own.occStatus, 'CONFIRMED', own.occNo);
        conditionalUpdate(db,
          `UPDATE adv_offset_occupation
              SET confirmed_cents = confirmed_cents + ?, occ_status = 'CONFIRMED',
                  version = version + 1, updated_at = ?
            WHERE occ_id = ? AND version = ?`,
          [confirmedNow, at, own.occId, own.version], { what: `冲抵占用 ${own.occNo}` });
      }

      // 预算：预占转已使用（F15 的事务内接口，覆盖费用全额）
      const budResult = confirmInTx(db, {
        bizType, bizNo: rb.rbNo, expenseCents: E,
        operatorEmpId: operator.empId, operatorAccount: operator.empNo, idemKey: p.idemKey,
      });

      conditionalUpdate(db,
        `UPDATE biz_reimburse SET rb_status = ?, version = version + 1, updated_at = ?
          WHERE rb_id = ? AND version = ?`,
        [toRbStatus, at, rb.rbId, rb.version], { what: `报销单 ${rb.rbNo}` });

      writeOpLog(db, {
        bizType: 'WRITEOFF', bizNo: woNo, action: 'WO_CONFIRM',
        operatorEmpId: operator.empId, operatorAccount: operator.empNo,
        beforeStatus: rb.rbStatus, afterStatus: toRbStatus, objVersion: rb.version + 1,
        amountCents: E, idemKey: p.idemKey, result: 'SUCCESS',
        reason: `核销 ${woNo}：批准 E ${E} 分，冲抵 O ${O} 分，补付 ${supplementCents} 分` +
                `；同步释放本单冲抵占用 ${own?.occNo ?? '无'}` +
                `（退回可冲抵 ${releasedFromOcc} 分）`, at,
      });

      // 核销后的余额（同一事务内重读，返回给页面即时刷新）
      const after = mustBalance(db, matterNo);
      const unsettledAfter = after.disbursedCents - after.writeoffCents - after.repaidCents;

      return {
        woNo, matterNo, matterTitle: matter?.matterTitle ?? null,
        bizNo: rb.rbNo, bizType, bizVersion: rb.version, expenseItemNo,
        expenseApprovedCents: E, expenseApproved: formatCents(E),
        offsetCents: O, offset: formatCents(O),
        supplementCents, supplement: formatCents(supplementCents),
        mode: O === E ? 'FULL_OFFSET' : (O === 0 ? 'NO_OFFSET' : 'PART_OFFSET'),
        paymentStatus: 'UNPAID',
        srcOffsetOccNo: own?.occNo ?? null,
        releasedFromOccCents: releasedFromOcc,
        releasedFromOcc: formatCents(releasedFromOcc),
        rbStatus: toRbStatus, rbVersion: rb.version + 1,
        budget: { confirmedCents: budResult.confirmedCents,
          confirmed: formatCents(budResult.confirmedCents),
          inheritedCents: budResult.inheritedCents,
          ownUsedCents: budResult.ownUsedCents,
          occNo: budResult.occNo, assignCount: budResult.assignCount },
        balanceAfter: {
          unsettledCents: unsettledAfter, unsettled: formatCents(unsettledAfter),
          offsettableCents: after.offsettableCents, offsettable: formatCents(after.offsettableCents),
          writeoffCents: after.writeoffCents, writeoff: formatCents(after.writeoffCents),
        },
        settlement: evaluateSettlement({
          unsettledCents: unsettledAfter, offsetOccCents: after.offsetOccCents,
          repayFreezeCents: after.repayFreezeCents, openReconCnt: after.openReconCnt,
        }),
        operatorEmpNo: operator.empNo, operatorName: operator.empName,
        woAt: at, version: 0, semantics: OP_SEMANTICS.CONFIRM,
        note: supplementCents > 0
          ? `批准 ≠ 已付款：补付 ${formatCentsDisplay(supplementCents)} 仍为 UNPAID，需财务付款后才算执行完毕`
          : '全额冲抵，无补付待付款',
      };
    }), { name: 'sp_adv_writeoff_confirm' });

  return { ok: true, replayed, resultCode, data: result,
    verdict: pass(replayed
      ? `幂等重放：核销单 ${result.woNo} 已于首次请求登记，未产生第二笔核销`
      : `核销成功：${result.woNo} 冲抵 ${formatCentsDisplay(result.offsetCents)}、` +
        `补付 ${formatCentsDisplay(result.supplementCents)}` +
        `（E ${formatCentsDisplay(result.expenseApprovedCents)} − O ${formatCentsDisplay(result.offsetCents)}）`,
      { woNo: result.woNo, replayed }) };
}

/**
 * 补付执行结果登记（CONFIRM）。
 * 第十五章：审批结果与执行结果分别记录，批准 ≠ 已付款。
 * 因此付款是独立动作，有自己的状态机 PAYMENT_STATUS 与处理日志。
 *
 * @param {object} p
 * @param {string} p.loginEmpNo
 * @param {string} p.woNo
 * @param {'PART_PAID'|'PAID'|'PAY_FAILED'} p.paymentStatus
 * @param {number} p.version      核销单版本，必填
 * @param {string} [p.paymentNo]  PAID / PART_PAID 必填
 * @param {string} [p.reason]     PAY_FAILED 必填
 * @param {string} [p.idemKey]
 */
export function markPayment(p) {
  const operator = guarded(() => resolveOperator(p.loginEmpNo), '身份解析');
  enforcePolicy({ operator, operationKind: 'PAY', action: '补付付款登记' });
  const to = String(p.paymentStatus ?? '').trim();
  if (!['PART_PAID', 'PAID', 'PAY_FAILED', 'UNPAID'].includes(to)) {
    throw new AppError(`付款状态非法：${p.paymentStatus}，只允许 PART_PAID / PAID / PAY_FAILED / UNPAID`,
      'FIELD_INVALID', { httpStatus: 400, detail: { received: p.paymentStatus } });
  }
  if (to === 'PAY_FAILED' && !String(p.reason ?? '').trim()) {
    throw new AppError('付款失败必须填写失败原因，便于对账与重试', 'FIELD_REQUIRED',
      { httpStatus: 400, detail: { field: 'reason' } });
  }
  if ((to === 'PAID' || to === 'PART_PAID') && !String(p.paymentNo ?? '').trim()) {
    throw new AppError('登记付款必须填写付款单号 paymentNo（模拟财务也要留痕）',
      'FIELD_REQUIRED', { httpStatus: 400, detail: { field: 'paymentNo' } });
  }

  const { result, replayed, resultCode } = writeTx((db) => idempotent(db,
    { key: p.idemKey ?? `PAY:${p.woNo}:${to}:${p.version}`, scope: 'ADV_WO_PAYMENT',
      payload: { woNo: p.woNo, paymentStatus: to, paymentNo: p.paymentNo ?? null, version: p.version ?? null } },
    () => {
      const w = loadWriteoff(db, p.woNo);
      assertVersion(w.version, p.version, `核销单 ${w.woNo}`);
      if (w.woStatus !== 'EFFECTIVE') {
        throw new StateError(`核销单 ${w.woNo} 状态为 ${w.woStatus}，已冲正的核销不能再登记付款`,
          { woStatus: w.woStatus });
      }
      if (w.supplementCents === 0 && to !== 'PAID') {
        throw new StateError(
          `核销单 ${w.woNo} 补付金额为 0（全额冲抵），不存在待付款项；` +
          `若要把执行结果标记为已完成，请直接登记 PAID`,
          { supplementCents: 0, paymentStatus: to });
      }
      assertTransition('PAYMENT_STATUS', w.paymentStatus, to, w.woNo);

      const at = nowIso();
      // payment_at 只在真的付出去（含部分付款）时才写：
      // UNPAID / PAY_FAILED 都没有「付款时点」，填了会让对账误判。
      const paymentAt = (to === 'PAID' || to === 'PART_PAID') ? at : null;
      conditionalUpdate(db,
        `UPDATE adv_writeoff
            SET payment_status = ?, payment_no = ?, payment_at = ?,
                version = version + 1, updated_at = ?
          WHERE wo_id = ? AND version = ?`,
        [to, p.paymentNo ?? null, paymentAt, at, w.woId, w.version],
        { what: `核销单 ${w.woNo}` });

      // 补付付清后，报销单才算执行完毕（RB_STATUS: PART_EXECUTED → EXECUTED）
      let rbStatus = null;
      if (to === 'PAID') {
        const rb = row(db.prepare(
          'SELECT rb_id, rb_no, rb_status, version FROM biz_reimburse WHERE rb_no = ?').get(w.bizNo));
        if (rb && rb.rbStatus === 'PART_EXECUTED') {
          assertTransition('RB_STATUS', rb.rbStatus, 'EXECUTED', rb.rbNo);
          conditionalUpdate(db,
            `UPDATE biz_reimburse SET rb_status = 'EXECUTED', version = version + 1, updated_at = ?
              WHERE rb_id = ? AND version = ?`,
            [at, rb.rbId, rb.version], { what: `报销单 ${rb.rbNo}` });
          rbStatus = 'EXECUTED';
        } else {
          rbStatus = rb?.rbStatus ?? null;
        }
      }

      writeOpLog(db, {
        bizType: 'WRITEOFF', bizNo: w.woNo, action: to === 'PAY_FAILED' ? 'WO_PAY_FAILED' : 'WO_PAY',
        operatorEmpId: operator.empId, operatorAccount: operator.empNo,
        beforeStatus: w.paymentStatus, afterStatus: to, objVersion: w.version + 1,
        amountCents: w.supplementCents, idemKey: p.idemKey ?? null, result: 'SUCCESS',
        reason: to === 'PAY_FAILED'
          ? `补付 ${w.supplementCents} 分付款失败：${String(p.reason).trim()}`
          : `补付 ${w.supplementCents} 分登记为 ${to}，付款单号 ${p.paymentNo}`, at,
      });
      return { woNo: w.woNo, bizNo: w.bizNo, paymentStatus: to,
        paymentNo: p.paymentNo ?? null, paymentAt,
        supplementCents: w.supplementCents, supplement: formatCents(w.supplementCents),
        rbStatus, version: w.version + 1, semantics: OP_SEMANTICS.CONFIRM, at };
    }), { name: 'sp_adv_wo_payment' });

  return { ok: true, replayed, resultCode, data: result,
    verdict: pass(result.paymentStatus === 'PAY_FAILED'
      ? `核销单 ${result.woNo} 补付登记为付款失败，原因已留痕；失败可重试，重试不重复记账`
      : `核销单 ${result.woNo} 补付 ${formatCentsDisplay(result.supplementCents)} 登记为 ${result.paymentStatus}`,
      { woNo: result.woNo, paymentStatus: result.paymentStatus, replayed }) };
}

/**
 * 付款失败后重试（CONFIRM）。
 * PAY_FAILED → UNPAID 是状态机允许的迁移；回到 UNPAID 后可以重新登记付款，
 * 不会因为「已经失败过一次」而卡死，也不会重复记账（金额始终取自核销单）。
 */
export function retryPayment(p) {
  const w = guarded(() => withReadTransaction((db) => loadWriteoff(db, p.woNo)), '核销单读取');
  if (w.paymentStatus !== 'PAY_FAILED') {
    throw new StateError(
      `核销单 ${w.woNo} 当前付款状态为 ${w.paymentStatus}，只有付款失败（PAY_FAILED）才能重试`,
      { paymentStatus: w.paymentStatus }, 'PAYMENT_NOT_FAILED');
  }
  return markPayment({ ...p, paymentStatus: 'UNPAID', paymentNo: null,
    reason: p.reason ?? '付款失败后重新发起',
    idemKey: p.idemKey ?? `PAYRETRY:${p.woNo}:${w.version}` });
}

/**
 * 核销冲正（REVERSED）——课程要求的「删除」在资金台账上的落实形式。
 *
 * 已生效的核销记录不做物理删除：保留原行、置 REVERSED、写冲正原因与操作人，
 * 这样审计能看到「谁在什么时候把哪一笔核销撤掉了、为什么」。
 *
 * 冲正同时要做三笔反向记账，缺一即账目不平：
 *   1. W 减少：wo_status 转 REVERSED 后，v_adv_balance 的 W 只汇总 EFFECTIVE 行，
 *      未结清余额与可冲抵余额自动回到核销前；
 *   2. 预算红字回冲：调 F15 reverseConfirmInTx，一手把 bud_budget.used_cents 减回去，
 *      一手补记 occ_kind='REVERSE' 的红字预占把有效预占加回来。
 *      两步必须同做：确认时「已使用 +E、有效预占 −E」，可用额度不变；
 *      冲正若只减已使用，可用额度就会凭空多出 E，等于预算被超发一次。
 *   3. 报销单状态回退到 APPROVED，允许重新核销（eff_biz_key 生成列随 REVERSED 变 NULL，
 *      唯一约束自动让位给新的生效核销；红字预占的 biz_no 仍是本单号，
 *      所以重新核销时 readBudgetCoverage 能直接认到本单的预算覆盖，不必重走正式提交）。
 *
 * 限制：
 *   · 不把已 CONFIRMED 的冲抵占用 / 预算预占改回 OCCUPIED——三个状态机里 CONFIRMED 都是终态，
 *     逆向迁移等于篡改台账；会计上的正确做法是红字冲销，即上面的第 2 笔。
 *   · 不自动退回已付款项——补付若已 PAID，冲正会被拒绝，必须先走付款冲正流程。
 *
 * @param {object} p loginEmpNo / woNo / reason（必填）/ version / idemKey
 */
export function reverse(p) {
  const operator = guarded(() => resolveOperator(p.loginEmpNo), '身份解析');
  // 冲正会同时改动 W、预算已使用与报销单状态，属于受控处理动作。
  // 复用 WO_CONFIRM 的权限口径：只有具备财务处理权限的在职员工能发起。
  enforcePolicy({ operator, operationKind: 'WO_CONFIRM', action: '核销冲正' });
  if (!String(p.reason ?? '').trim()) {
    throw new AppError('核销冲正必须填写冲正原因；无原因的状态更正无法审计',
      'FIELD_REQUIRED', { httpStatus: 400, detail: { field: 'reason' } });
  }
  if (!p.idemKey) {
    throw new AppError('核销冲正必须携带幂等键 idemKey', 'IDEM_KEY_REQUIRED', { httpStatus: 400 });
  }

  const { result, replayed, resultCode } = writeTx((db) => idempotent(db,
    { key: p.idemKey, scope: 'ADV_WO_REVERSE',
      payload: { woNo: p.woNo, reason: String(p.reason).trim(), version: p.version ?? null } },
    () => {
      const w = loadWriteoff(db, p.woNo);
      assertVersion(w.version, p.version, `核销单 ${w.woNo}`);
      assertTransition('WO_STATUS', w.woStatus, 'REVERSED', w.woNo);
      if (w.paymentStatus === 'PAID' || w.paymentStatus === 'PART_PAID') {
        throw new StateError(
          `核销单 ${w.woNo} 的补付已登记为 ${w.paymentStatus}，钱已经付出去了；` +
          `必须先冲正付款，再冲正核销，否则台账与银行流水对不上`,
          { paymentStatus: w.paymentStatus }, 'PAYMENT_NOT_REVERSED');
      }
      const reason = String(p.reason).trim();
      const at = nowIso();

      conditionalUpdate(db,
        `UPDATE adv_writeoff
            SET wo_status = 'REVERSED', reverse_reason = ?,
                version = version + 1, updated_at = ?
          WHERE wo_id = ? AND version = ?`,
        [reason, at, w.woId, w.version], { what: `核销单 ${w.woNo}` });

      // expenseCents 传本次核销的费用全额 E：F15 用它与预算台账交叉校验，
      // 一旦「已确认的预算占用 ≠ E」就拒绝冲正并要求对账，绝不写一个猜出来的回冲金额。
      const bud = reverseConfirmInTx(db, {
        bizType: w.bizType, bizNo: w.bizNo, expenseCents: w.expenseApprovedCents,
        reason: `核销单 ${w.woNo} 冲正`,
        operatorEmpId: operator.empId, operatorAccount: operator.empNo, idemKey: p.idemKey,
      });

      // 报销单退回 APPROVED，允许重新核销
      let rbStatus = null;
      const rb = row(db.prepare(
        'SELECT rb_id, rb_no, rb_status, version FROM biz_reimburse WHERE rb_no = ?').get(w.bizNo));
      if (rb && (rb.rbStatus === 'PART_EXECUTED' || rb.rbStatus === 'EXECUTED')) {
        conditionalUpdate(db,
          `UPDATE biz_reimburse SET rb_status = 'APPROVED', version = version + 1, updated_at = ?
            WHERE rb_id = ? AND version = ?`,
          [at, rb.rbId, rb.version], { what: `报销单 ${rb.rbNo}` });
        rbStatus = 'APPROVED';
      }

      writeOpLog(db, {
        bizType: 'WRITEOFF', bizNo: w.woNo, action: 'WO_REVERSE',
        operatorEmpId: operator.empId, operatorAccount: operator.empNo,
        beforeStatus: 'EFFECTIVE', afterStatus: 'REVERSED', objVersion: w.version + 1,
        amountCents: w.offsetCents, idemKey: p.idemKey, result: 'SUCCESS',
        reason: `冲正核销 ${w.woNo}（冲抵 ${w.offsetCents} 分、补付 ${w.supplementCents} 分）：${reason}` +
                `；预算红字回冲 ${bud.returnedCents} 分`, at,
      });

      const after = mustBalance(db, w.matterNo);
      return {
        woNo: w.woNo, matterNo: w.matterNo, bizNo: w.bizNo,
        woStatus: 'REVERSED', reverseReason: reason,
        reversedOffsetCents: w.offsetCents, reversedOffset: formatCents(w.offsetCents),
        reversedSupplementCents: w.supplementCents, reversedSupplement: formatCents(w.supplementCents),
        budget: { reversed: bud.reversed, returnedCents: bud.returnedCents,
          returned: formatCents(bud.returnedCents), budgetCode: bud.budgetCode,
          budgets: bud.budgets ?? [], reverseOccNos: bud.reverseOccNos ?? [],
          reason: bud.reason ?? null },
        rbStatus, version: w.version + 1,
        balanceAfter: {
          unsettledCents: after.unsettledCents, unsettled: formatCents(after.unsettledCents),
          offsettableCents: after.offsettableCents, offsettable: formatCents(after.offsettableCents),
          writeoffCents: after.writeoffCents, writeoff: formatCents(after.writeoffCents),
        },
        operatorEmpNo: operator.empNo, operatorName: operator.empName,
        reversedAt: at, semantics: OP_SEMANTICS.CONFIRM,
        note: '原核销记录保留，仅状态更正为 REVERSED（可追溯的状态更正，不做物理删除）',
      };
    }), { name: 'sp_adv_writeoff_reverse' });

  return { ok: true, replayed, resultCode, data: result,
    verdict: pass(replayed
      ? `幂等重放：核销单 ${result.woNo} 已于首次请求冲正，未产生第二次回冲`
      : `核销单 ${result.woNo} 已冲正：冲抵 ${formatCentsDisplay(result.reversedOffsetCents)} 退回可冲抵余额，` +
        `预算红字回冲 ${formatCentsDisplay(result.budget.returnedCents)}；原记录保留可追溯`,
      { woNo: result.woNo, replayed }) };
}

// 五、内部工具

/** 读取报销单，读不到抛 404（「查无记录」与「数据库不可用」必须分开）。 */
function loadReimburse(db, bizNo) {
  const no = String(bizNo ?? '').trim();
  if (!no) throw new AppError('缺少报销单号 bizNo', 'FIELD_REQUIRED', { httpStatus: 400 });
  const rb = row(db.prepare('SELECT * FROM biz_reimburse WHERE rb_no = ?').get(no));
  if (!rb) throw new NotFoundError(`报销单 ${bizNo} 不存在`, { bizNo });
  return rb;
}

/** 读取核销单，读不到抛 404。 */
function loadWriteoff(db, woNo) {
  const no = String(woNo ?? '').trim();
  if (!no) throw new AppError('缺少核销单号 woNo', 'FIELD_REQUIRED', { httpStatus: 400 });
  const w = row(db.prepare('SELECT * FROM adv_writeoff WHERE wo_no = ?').get(no));
  if (!w) throw new NotFoundError(`核销单 ${woNo} 不存在`, { woNo });
  return w;
}

/**
 * 在事务内重读事项余额。
 * 不复用 getBalance() 的原因：getBalance 自带 guarded + 只读事务，
 * 而这里已经处在写事务中，需要的是「同一事务内的一致快照」。
 */
function mustBalance(db, matterNo) {
  if(!matterNo)return {disbursedCents:0,writeoffCents:0,repaidCents:0,offsetOccCents:0,
    repayFreezeCents:0,openReconCnt:0,unsettledCents:0,offsettableCents:0};
  const b = row(db.prepare(
    `SELECT matter_no, disbursed_cents, writeoff_cents, repaid_cents,
            offset_occ_cents, repay_freeze_cents, open_recon_cnt,
            unsettled_cents, offsettable_cents
       FROM v_adv_balance WHERE matter_no = ?`).get(matterNo));
  if (!b) throw new NotFoundError(`业务事项 ${matterNo} 不存在，无法核销`, { matterNo });
  if (b.unsettledCents < 0) {
    throw new StateError(
      `事项 ${matterNo} 未结清余额为 ${formatCentsDisplay(b.unsettledCents)}（负数），` +
      `账目已出现异常，须先进入对账再处理本单`,
      { matterNo, unsettledCents: b.unsettledCents }, 'BALANCE_NEGATIVE');
  }
  return b;
}

/**
 * 汇总本单在预算侧已有的覆盖额度：本单自己的有效预占 + 已登记的 ACTIVE 承接分配。
 * 与 F15 的 assignablePool 口径一致，只是这里站在「本单」的角度求和。
 */
function readBudgetCoverage(db, bizType, bizNo) {
  const own = row(db.prepare(
    `SELECT COALESCE(SUM(amount_cents - used_cents - released_cents),0) AS c
       FROM bud_occupation
      WHERE biz_type = ? AND biz_no = ? AND occ_status IN ('OCCUPIED','PART_USED')`)
    .get(bizType, bizNo));
  const inherited = db.prepare(
    `SELECT COALESCE(SUM(amount_cents),0) AS c FROM bud_occ_assignment
      WHERE dst_biz_type = ? AND dst_biz_no = ? AND assign_status = 'ACTIVE'`)
    .get(bizType, bizNo).c;
  const ownCents = own?.c ?? 0;
  return { ownCents, inheritedCents: inherited, coveredCents: ownCents + inherited };
}

/** 列表/详情统一的展示装饰：金额字符串孪生字段 + 一句话说明。 */
function decorateWriteoff(w) {
  const d = exposeMoney(w);
  d.summary = w.woStatus === 'REVERSED'
    ? `已冲正（原冲抵 ${formatCentsDisplay(w.offsetCents)}、补付 ${formatCentsDisplay(w.supplementCents)}）：${w.reverseReason ?? '原因未填'}`
    : `批准 ${formatCentsDisplay(w.expenseApprovedCents)} = 冲抵 ${formatCentsDisplay(w.offsetCents)}` +
      ` + 补付 ${formatCentsDisplay(w.supplementCents)}` +
      (w.paymentStatus === 'PAID' ? '（补付已付清）'
        : w.paymentStatus === 'PART_PAID' ? '（补付部分已付）'
        : w.paymentStatus === 'PAY_FAILED' ? '（补付付款失败，待重试）'
        : w.supplementCents > 0 ? '（补付待付款）' : '（无补付）');
  return d;
}

/** 台账行的一句话结论。 */
function writeoffVerdict(w) {
  const ev = { woNo: w.woNo, bizNo: w.bizNo, matterNo: w.matterNo,
    formula: '本次补付 = E − O', E: w.expenseApprovedCents, O: w.offsetCents,
    supplement: w.supplementCents, readAt: w.updatedAt };
  if (w.woStatus === 'REVERSED') {
    return needReview(
      `核销单 ${w.woNo} 已冲正（${w.reverseReason ?? '原因未填'}），` +
      `不再计入已核销 W；原记录保留以供追溯`, ev);
  }
  if (w.paymentStatus === 'PAY_FAILED') {
    return notSatisfied(
      `核销单 ${w.woNo} 的补付 ${formatCentsDisplay(w.supplementCents)} 付款失败，` +
      `须重试付款或进入对账，不能视为已结清`, ev);
  }
  if (w.supplementCents > 0 && w.paymentStatus !== 'PAID') {
    return needReview(
      `核销单 ${w.woNo} 已生效：冲抵 ${formatCentsDisplay(w.offsetCents)}、` +
      `补付 ${formatCentsDisplay(w.supplementCents)}；补付尚未付清（${w.paymentStatus}），` +
      `批准 ≠ 已付款，事项不能据此结清`, ev);
  }
  return pass(
    `核销单 ${w.woNo} 已生效并完成执行：冲抵 ${formatCentsDisplay(w.offsetCents)}、` +
    `补付 ${formatCentsDisplay(w.supplementCents)}`, ev);
}

/** 返回实际生效的筛选条件。 */
function echoWriteoffFilters(f) {
  const active = [];
  const push = (label, v) => { if (v !== undefined && v !== null && String(v).trim() !== '') active.push({ label, value: String(v).trim() }); };
  push('核销单号或报销单号', f.woKeyword);
  push('事项（编号或标题）', f.matterKeyword);
  push('归属人（工号或姓名）', f.ownerKeyword);
  push('付款单号', f.paymentNoKeyword);
  push('业务类别', f.bizType);
  push('核销状态', f.woStatus);
  push('付款状态', f.paymentStatus);
  push('部门', f.deptCode);
  push('补付下限（元）', f.supplementMin);
  push('补付上限（元）', f.supplementMax);
  push('冲抵下限（元）', f.offsetMin);
  push('冲抵上限（元）', f.offsetMax);
  push('核销日期起', f.woFrom);
  push('核销日期止', f.woTo);
  return { conditionCount: active.length, conditions: active, meetsCourseRule: active.length >= 3 };
}

/** 数据库不可用 → UNDETERMINED：核销查不到绝不等于「无需核销」或「已结清」。 */
function undeterminedWriteoff(e, what) {
  if (e && e.code === 'DB_UNAVAILABLE') {
    return { ok: false, data: null,
      verdict: undetermined(
        `${what}暂时无法判断：${e.message}。数据库不可用既不能判定为「无需核销」，` +
        `也不能判定为「已结清」，本项检查标记为「检查未完成」`, { code: e.code, what }) };
  }
  throw e;
}
