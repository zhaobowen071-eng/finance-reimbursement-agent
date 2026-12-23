// match.js · F12 备用金匹配与余额管理（含 P09 台账查询）
// 责任人 C   版本 V1.0   日期 2026-10-18
// 完成标准（《四人小组详细任务安排》第八章 F12）
//   「同归属人同事项匹配，展示占用及有效可冲抵余额。」
// 业务口径（《完整业务逻辑》第七章、第九章、第十四章）
//   · 后台按归属人和事项匹配备用金，不靠用户勾选跳过查询；
//   · 仅「已申请」或「已批准未发放」不形成已领备用金余额，不能冲抵；
//   · 多候选或存在歧义时不能任意扣减，必须返回 NEED_REVIEW；
//   · 数据库不可用返回 UNDETERMINED，不等于「无备用金」。
// 本文件所有函数都是 QUERY / PREVIEW 语义，不写任何资金表。

import { guarded } from '../db/database.js';
import { withReadTransaction } from '../db/tx.js';
import { formatCents, formatCentsDisplay, exposeMoney } from '../domain/money.js';
import { OP_SEMANTICS, evaluateSettlement } from '../domain/dict.js';
import { planOffset } from '../domain/balance.js';
import { notSatisfied, needReview, missingInfo, pass, undetermined, VERDICT } from '../domain/verdict.js';
import { QueryBuilder, normalizePage, readMoneyCents, row, rows, yuanToCentsFilter } from '../service/common.js';

/** 接口语义声明，供 A/B/D 与文档统一引用。 */
export const SEMANTICS = Object.freeze({
  getBalance: OP_SEMANTICS.QUERY,
  findCandidates: OP_SEMANTICS.QUERY,
  listMatters: OP_SEMANTICS.QUERY,
  getMatterDetail: OP_SEMANTICS.QUERY,
  forecastSettlement: OP_SEMANTICS.PREVIEW,
});

const BALANCE_COLUMNS = `matter_no, matter_id, owner_emp_id, owner_emp_no, owner_name,
       matter_title, biz_category, dept_code, project_code, currency, budget_id,
       matter_status, matter_version, matter_updated_at,
       disbursed_cents, writeoff_cents, repaid_cents, offset_occ_cents, repay_freeze_cents,
       open_recon_cnt, app_cnt, applied_cents, approved_cents,
       unsettled_cents, offsettable_cents`;

/**
 * 查询某事项的备用金余额（P / W / R / H / F + 未结清 + 可冲抵 + 结清判断）。
 *
 * @param {string} matterNo
 * @returns {{ok:boolean, verdict:object, data:object|null}}
 */
export function getBalance(matterNo) {
  if (!matterNo || String(matterNo).trim() === '') {
    return { ok: false, verdict: missingInfo('缺少事项编号 matterNo，无法查询备用金余额'), data: null };
  }
  try {
    return guarded(() => withReadTransaction((db) => {
      const b = row(db.prepare(`SELECT ${BALANCE_COLUMNS} FROM v_adv_balance WHERE matter_no = ?`)
        .get(String(matterNo).trim()));
      if (!b) {
        return { ok: false,
          verdict: notSatisfied(`事项 ${matterNo} 不存在，无法查询备用金余额`,
            { source: 'v_adv_balance', matterNo }),
          data: null };
      }
      const settle = evaluateSettlement({
        unsettledCents: b.unsettledCents, offsetOccCents: b.offsetOccCents,
        repayFreezeCents: b.repayFreezeCents, openReconCnt: b.openReconCnt,
      });
      return {
        ok: true,
        verdict: balanceVerdict(b),
        data: {
          ...exposeMoney(b),
          settlement: settle,
          readAt: new Date().toISOString(),
          source: 'v_adv_balance（P/W/R/H/F 口径固化在视图中，服务层不再重算）',
        },
      };
    }), '备用金余额查询');
  } catch (e) {
    return undeterminedResult(e, '备用金余额查询');
  }
}

/** 余额查询结论：说清「有没有钱可以用、为什么」。 */
function balanceVerdict(b) {
  const ev = { matterNo: b.matterNo, source: 'v_adv_balance',
    formula: '未结清 = P−W−R；可冲抵 = P−W−R−H−F',
    P: b.disbursedCents, W: b.writeoffCents, R: b.repaidCents,
    H: b.offsetOccCents, F: b.repayFreezeCents, readAt: b.matterUpdatedAt };
  if (b.disbursedCents === 0) {
    const applied = b.appliedCents > 0;
    return notSatisfied(
      applied
        ? `事项 ${b.matterNo} 备用金已申请 ${formatCentsDisplay(b.appliedCents)}` +
          (b.approvedCents > 0 ? `、已批准 ${formatCentsDisplay(b.approvedCents)}` : '') +
          `，但尚未实际发放；未发放不形成已领余额，不能冲抵任何费用`
        : `事项 ${b.matterNo} 没有备用金发放记录，可冲抵余额为 0`,
      ev);
  }
  if (b.offsettableCents < 0) {
    return notSatisfied(
      `事项 ${b.matterNo} 可冲抵余额为 ${formatCentsDisplay(b.offsettableCents)}（负数），` +
      `说明在途占用与冻结已超过未结清余额，属异常数据，须先进入对账`, ev);
  }
  if (b.offsettableCents === 0) {
    // 可冲抵为 0 有两种完全不同的原因，必须分开表达：
    //   · 未结清余额本身已为 0——钱已核销完、已还清，甚至已结清认定。
    //     这是最干净的台账状态，给 NEED_REVIEW 会让 P09 上最规范的记录
    //     一直挂着「待复核」，并通过 mergeVerdicts 把 D 的综合结论拖成「转人工」，
    //     制造假升级；复核标记一旦被滥用，真正需要复核的那条就没人看了。
    //   · 未结清还有钱，但被在途冲抵占用 H 或还款冻结 F 全部占住——这才需要人去核。
    // 注：offsettable = unsettled − H − F，所以 unsettled=0 且 offsettable=0 时 H、F 必为 0。
    if (b.unsettledCents === 0) {
      return pass(
        `事项 ${b.matterNo} 未结清余额已为 0（P ${formatCentsDisplay(b.disbursedCents)} − ` +
        `W ${formatCentsDisplay(b.writeoffCents)} − R ${formatCentsDisplay(b.repaidCents)}），` +
        `且无在途占用与还款冻结，可冲抵为 0 属正常状态` +
        (b.matterStatus === 'SETTLED' ? '；该事项已完成结清认定' : ''), ev);
    }
    const why = [];
    if (b.offsetOccCents > 0) why.push(`在途冲抵占用 ${formatCentsDisplay(b.offsetOccCents)}`);
    if (b.repayFreezeCents > 0) why.push(`待确认还款冻结 ${formatCentsDisplay(b.repayFreezeCents)}`);
    return needReview(
      `事项 ${b.matterNo} 未结清 ${formatCentsDisplay(b.unsettledCents)}，` +
      `但当前可冲抵余额为 0（${why.join('、') || '原因待核'}）；` +
      `需确认相关单据处理完成后重查，不得直接从其他事项余额扣减`, ev);
  }
  return pass(
    `事项 ${b.matterNo} 未结清 ${formatCentsDisplay(b.unsettledCents)}，` +
    `当前可冲抵 ${formatCentsDisplay(b.offsettableCents)}` +
    (b.offsetOccCents > 0 ? `（另有在途占用 ${formatCentsDisplay(b.offsetOccCents)}）` : '') +
    (b.repayFreezeCents > 0 ? `（另有还款冻结 ${formatCentsDisplay(b.repayFreezeCents)}）` : ''), ev);
}

/**
 * 按归属人 + 事项匹配可用的备用金候选（C3）。
 * 关键约束：
 *   · 只返回「实际已发放且余额 > 0」的事项——已申请/已批准未发放一律不作为候选；
 *   · 指定 matterNo 时只返回该事项，绝不"就近"换成别的事项的余额；
 *   · 命中多条时返回 NEED_REVIEW，由人选择，系统不任意扣减。
 *
 * @param {object} p
 * @param {string} p.ownerEmpNo 归属人工号（不是发起人工号，规则 ID06）
 * @param {string|null} [p.matterNo]
 * @param {string} [p.bizCategory] DAILY / TRAVEL
 * @param {number} [p.minOffsettableCents] 至少要有这么多可冲抵余额才列为候选
 * @returns {{ok:boolean, verdict:object, data:Array<object>, count:number}}
 */
export function findCandidates(p) {
  if (!p?.ownerEmpNo) {
    return { ok: false, count: 0, data: [],
      verdict: missingInfo('缺少归属人工号 ownerEmpNo；备用金围绕归属人匹配，不能用发起人身份替代') };
  }
  try {
    return guarded(() => withReadTransaction((db) => {
      const owner = row(db.prepare('SELECT emp_id, emp_no, emp_name FROM sys_employee WHERE emp_no = ?')
        .get(String(p.ownerEmpNo).trim()));
      if (!owner) {
        return { ok: false, count: 0, data: [],
          verdict: notSatisfied(`归属人工号 ${p.ownerEmpNo} 在员工记录中不存在`, { ownerEmpNo: p.ownerEmpNo }) };
      }
      const qb = new QueryBuilder(
        `SELECT ${BALANCE_COLUMNS} FROM v_adv_balance`);
      qb.raw('owner_emp_id = ?', [owner.empId]);
      qb.raw('disbursed_cents > 0', []);           // 未发放不形成已领余额
      qb.eq('matter_status', 'OPEN');
      if (p.matterNo) qb.eq('matter_no', p.matterNo);
      if (p.bizCategory) qb.eq('biz_category', p.bizCategory);
      qb.order('ORDER BY offsettable_cents DESC, matter_no ASC');
      let list = qb.all(db);
      const minOffset = Number(p.minOffsettableCents ?? 0);
      if (minOffset > 0) list = list.filter((x) => x.offsettableCents >= minOffset);

      const usable = list.filter((x) => x.offsettableCents > 0);
      const data = exposeMoney(list);
      let v;
      if (p.matterNo && list.length === 0) {
        v = notSatisfied(
          `归属人 ${owner.empNo}（${owner.empName}）在事项 ${p.matterNo} 下没有已发放且未结清的备用金；` +
          `其他事项的余额不得挪用于本事项`,
          { ownerEmpNo: owner.empNo, matterNo: p.matterNo });
      } else if (usable.length === 0) {
        v = notSatisfied(
          `匹配到 ${list.length} 条备用金记录，但可冲抵余额均为 0，无法用于本次冲抵`,
          { ownerEmpNo: owner.empNo, matched: list.length });
      } else if (!p.matterNo && usable.length > 1) {
        v = needReview(
          `归属人 ${owner.empNo} 存在 ${usable.length} 个可用备用金事项（` +
          usable.map((x) => `${x.matterNo} 可冲抵 ${formatCentsDisplay(x.offsettableCents)}`).join('、') +
          `）；请明确指定本次冲抵对应的事项，系统不会自动择一扣减`,
          { ownerEmpNo: owner.empNo, candidates: usable.map((x) => x.matterNo) });
      } else {
        v = pass(
          `匹配到备用金事项 ${usable[0].matterNo}（${usable[0].matterTitle}），` +
          `未结清 ${formatCentsDisplay(usable[0].unsettledCents)}、可冲抵 ${formatCentsDisplay(usable[0].offsettableCents)}`,
          { ownerEmpNo: owner.empNo, matterNo: usable[0].matterNo,
            matterVersion: usable[0].matterVersion });
      }
      return { ok: true, verdict: v, data, count: list.length };
    }), '备用金候选匹配');
  } catch (e) {
    const r = undeterminedResult(e, '备用金候选匹配');
    return { ...r, count: 0, data: [] };
  }
}

/**
 * P09 备用金台账列表：组合查询 + 分页。
 * 支持的查询条件（≥3 项，含文本与下拉）：
 *   文本：ownerKeyword（工号或姓名）、matterKeyword（事项号或标题）
 *   下拉：bizCategory、matterStatus、deptCode、fundState（余额状态）
 *   数值：unsettledMin / unsettledMax（元）
 *
 * @param {object} filter
 * @param {{page?:number,pageSize?:number}} pageOpt
 */
export function listMatters(filter = {}, pageOpt = {}) {
  try {
    return guarded(() => withReadTransaction((db) => {
      const base = `SELECT ${BALANCE_COLUMNS},
          (SELECT COUNT(*) FROM adv_disbursement d
            WHERE d.matter_no = v.matter_no AND d.disb_status='DISBURSED') AS disb_cnt,
          (SELECT COUNT(*) FROM adv_repayment r
            WHERE r.matter_no = v.matter_no AND r.rep_status='PENDING') AS pending_rep_cnt
        FROM v_adv_balance v`;
      const count = `SELECT COUNT(*) AS total FROM v_adv_balance v`;
      const qb = new QueryBuilder(base, { countSql: count });

      qb.eq('v.owner_emp_id', filter.ownerEmpId);
      qb.likeAny(['v.owner_emp_no', 'v.owner_name'], filter.ownerKeyword);
      qb.likeAny(['v.matter_no', 'v.matter_title'], filter.matterKeyword);
      qb.eq('v.biz_category', filter.bizCategory);
      qb.eq('v.matter_status', filter.matterStatus);
      qb.eq('v.dept_code', filter.deptCode);
      if (filter.unsettledMin !== undefined && filter.unsettledMin !== '') {
        qb.gte('v.unsettled_cents', yuanToCentsFilter(filter.unsettledMin, '未结清下限'), '未结清下限');
      }
      if (filter.unsettledMax !== undefined && filter.unsettledMax !== '') {
        qb.lte('v.unsettled_cents', yuanToCentsFilter(filter.unsettledMax, '未结清上限'), '未结清上限');
      }
      // 下拉：余额状态。这是对视图派生列的筛选，只能用 raw 条件表达
      switch (String(filter.fundState ?? '')) {
        case 'HAS_OFFSETTABLE': qb.raw('v.offsettable_cents > 0'); break;
        case 'NO_OFFSETTABLE':  qb.raw('v.offsettable_cents <= 0'); break;
        case 'UNSETTLED':       qb.raw('v.unsettled_cents <> 0'); break;
        case 'CLEARED':         qb.raw('v.unsettled_cents = 0'); break;
        case 'NOT_DISBURSED':   qb.raw('v.disbursed_cents = 0'); break;
        case 'HAS_OCCUPATION':  qb.raw('(v.offset_occ_cents > 0 OR v.repay_freeze_cents > 0)'); break;
        default: break;
      }
      qb.order('ORDER BY v.matter_no ASC');

      const pg = normalizePage(pageOpt);
      const res = qb.page(db, pg);
      // 金额字符串孪生字段统一由 exposeMoney 产出：
      // unsettledCents → unsettled = "1500.00"，前端不再自行除以 100。
      res.items = exposeMoney(res.items);
      res.echo = echoFilters(filter);
      res.ok = true;
      return res;
    }), '备用金台账查询');
  } catch (e) {
    const r = undeterminedResult(e, '备用金台账查询');
    return { ...r, items: [], pagination: null, echo: echoFilters(filter) };
  }
}

/** 元 → 分的筛选换算统一走 common.yuanToCentsFilter（三个台账共用一份）。 */

/** 返回实际生效的筛选条件。 */
function echoFilters(f) {
  const active = [];
  const push = (label, v) => { if (v !== undefined && v !== null && String(v).trim() !== '') active.push({ label, value: String(v).trim() }); };
  push('归属人（工号或姓名）', f.ownerKeyword);
  push('事项（编号或标题）', f.matterKeyword);
  push('业务类别', f.bizCategory);
  push('事项状态', f.matterStatus);
  push('部门', f.deptCode);
  push('余额状态', f.fundState);
  push('未结清下限（元）', f.unsettledMin);
  push('未结清上限（元）', f.unsettledMax);
  return { conditionCount: active.length, conditions: active,
    meetsCourseRule: active.length >= 3 };
}

/**
 * P09 事项详情：一次返回该事项的全部台账与处理历史。
 * 依据第十九章，各对象分别读取但同一只读事务内取快照，避免读到不一致的中间态。
 *
 * @param {string} matterNo
 */
export function getMatterDetail(matterNo) {
  const bal = getBalance(matterNo);
  if (!bal.ok) return bal;
  try {
    return guarded(() => withReadTransaction((db) => {
      const no = String(matterNo).trim();
      const matter = row(db.prepare('SELECT * FROM adv_matter WHERE matter_no = ?').get(no));
      const applications = rows(db.prepare(
        `SELECT a.*, e.emp_name AS approver_name FROM adv_application a
           LEFT JOIN sys_employee e ON e.emp_id = a.approver_emp_id
          WHERE a.matter_no = ? ORDER BY a.app_no`).all(no));
      const disbursements = rows(db.prepare(
        `SELECT * FROM adv_disbursement WHERE matter_no = ? ORDER BY disb_no`).all(no));
      const writeoffs = rows(db.prepare(
        `SELECT * FROM adv_writeoff WHERE matter_no = ? ORDER BY wo_no`).all(no));
      const repayments = rows(db.prepare(
        `SELECT * FROM adv_repayment WHERE matter_no = ? ORDER BY rep_no`).all(no));
      const offsetOcc = rows(db.prepare(
        `SELECT * FROM adv_offset_occupation WHERE matter_no = ? ORDER BY occ_no`).all(no));
      const budgetOcc = rows(db.prepare(
        `SELECT * FROM bud_occupation WHERE matter_no = ? ORDER BY occ_no`).all(no));
      const assignments = rows(db.prepare(
        `SELECT a.* FROM bud_occ_assignment a JOIN bud_occupation o ON o.occ_no = a.src_occ_no
          WHERE o.matter_no = ? ORDER BY a.assign_no`).all(no));
      const recons = rows(db.prepare(
        `SELECT * FROM adv_reconciliation WHERE matter_no = ? ORDER BY recon_no`).all(no));
      const logs = rows(db.prepare(
        `SELECT l.*, e.emp_name AS operator_name FROM sys_op_log l
           LEFT JOIN sys_employee e ON e.emp_id = l.operator_emp_id
          WHERE l.biz_no IN (
                  SELECT app_no FROM adv_application WHERE matter_no = ?
                  UNION SELECT disb_no FROM adv_disbursement WHERE matter_no = ?
                  UNION SELECT wo_no FROM adv_writeoff WHERE matter_no = ?
                  UNION SELECT rep_no FROM adv_repayment WHERE matter_no = ?
                  UNION SELECT occ_no FROM bud_occupation WHERE matter_no = ?
                  UNION SELECT ? )
          ORDER BY l.log_id`).all(no, no, no, no, no, no));
      const budget = matter?.budgetId
        ? row(db.prepare('SELECT * FROM v_bud_available WHERE budget_id = ?').get(matter.budgetId))
        : null;
      return {
        ok: true,
        verdict: bal.verdict,
        data: {
          balance: bal.data,
          matter: exposeMoney(matter),
          budget: exposeMoney(budget),
          applications: exposeMoney(applications),
          disbursements: exposeMoney(disbursements),
          writeoffs: exposeMoney(writeoffs),
          repayments: exposeMoney(repayments),
          offsetOccupations: exposeMoney(offsetOcc),
          budgetOccupations: exposeMoney(budgetOcc),
          assignments: exposeMoney(assignments),
          reconciliations: exposeMoney(recons),
          opLogs: exposeMoney(logs),
          readAt: new Date().toISOString(),
        },
      };
    }), '备用金事项详情');
  } catch (e) {
    return undeterminedResult(e, '备用金事项详情');
  }
}

/**
 * 结算测算（PREVIEW）：给定批准金额 E，算出 O 与补付，不落任何占用。
 * P11 页面与 D 的审核编排都调用它。
 *
 * @param {object} p
 * @param {string} p.matterNo
 * @param {string} p.bizNo        报销单号，用于取「本单有效占用」
 * @param {string} [p.bizType]    DAILY / TRAVEL
 * @param {number|string} p.expenseApprovedCents E，整数「分」（数字或纯整数字符串）
 * @param {number|string} [p.expenseApproved]    E，「元」（最多两位小数）；
 *        两个字段给一个即可，同时给时以 expenseApprovedCents 为准。
 *        单位由字段名决定，不做猜测：名为 *Cents 的一律按分，绝不 ×100。
 */
export function forecastSettlement(p) {
  try {
    return guarded(() => withReadTransaction((db) => {
      const no = String(p?.matterNo ?? '').trim();
      if (!no) {
        return { ok: false, data: null,
          verdict: missingInfo('缺少事项编号 matterNo，无法测算结算金额') };
      }
      const b = row(db.prepare(`SELECT ${BALANCE_COLUMNS} FROM v_adv_balance WHERE matter_no = ?`).get(no));
      if (!b) {
        return { ok: false, data: null,
          verdict: notSatisfied(`事项 ${p.matterNo} 不存在`, { matterNo: p.matterNo }) };
      }
      // 「本单有效占用」H_own：同一报销单在本事项下已预留但尚未转核销的部分。
      // 测算时要把这部分算回本单额度，否则同一单会被自己的占用挡住。
      const own = db.prepare(
        `SELECT COALESCE(SUM(amount_cents - confirmed_cents),0) AS c
           FROM adv_offset_occupation
          WHERE matter_no = ? AND occ_status='OCCUPIED'
            AND (? IS NULL OR biz_type = ?)
            AND (? IS NULL OR biz_no = ?)`)
        .get(no, p.bizType ?? null, p.bizType ?? null, p.bizNo ?? null, p.bizNo ?? null).c;
      // E 的单位由字段名决定：expenseApprovedCents 按分、expenseApproved 按元。
      // 不能用 parseMoneyToCents 直接读 *Cents 字段——它把数字当元 ×100，
      // 传 150000（分）会算成 15000000 分，金额静默放大 100 倍。
      const E = readMoneyCents(p, 'expenseApprovedCents', 'expenseApproved', '批准金额 E');
      const plan = planOffset({
        expenseApprovedCents: E,
        disbursedCents: b.disbursedCents, writeoffCents: b.writeoffCents,
        repaidCents: b.repaidCents, offsetOccCents: b.offsetOccCents,
        repayFreezeCents: b.repayFreezeCents, ownOccupationCents: own,
      });
      return {
        ok: true, verdict: plan.verdict,
        data: {
          matterNo: no, bizNo: p.bizNo ?? null, bizType: p.bizType ?? null,
          expenseApprovedCents: plan.E, offsetCents: plan.O, supplementCents: plan.supplementCents,
          unsettledCents: plan.unsettledCents, offsettableCents: plan.offsettableCents,
          ownOccupationCents: own, docQuotaCents: plan.docQuotaCents, mode: plan.mode,
          expenseApproved: formatCents(plan.E), offset: formatCents(plan.O),
          supplement: formatCents(plan.supplementCents),
          unsettled: formatCents(plan.unsettledCents), offsettable: formatCents(plan.offsettableCents),
          docQuota: formatCents(plan.docQuotaCents),
          semantics: OP_SEMANTICS.PREVIEW,
          note: '测算结果不是批准；正式核销前会在事务中重新读取动态余额并重算',
          readAt: new Date().toISOString(),
        },
      };
    }), '结算测算');
  } catch (e) {
    return undeterminedResult(e, '结算测算');
  }
}

/**
 * 统一的「数据库不可用 → UNDETERMINED」出口。
 * 三个查询接口都走这里，保证口径一致：
 * 查不到 ≠ 没有，故障时必须标记「检查未完成」，不能默认通过，
 * 也不能默认判定为「无备用金 / 预算不足」。
 */
function undeterminedResult(e, what) {
  if (e && e.code === 'DB_UNAVAILABLE') {
    return { ok: false, data: null,
      verdict: undetermined(
        `${what}暂时无法判断：${e.message}。` +
        `数据库不可用不等于没有备用金或预算不足，本项检查已标记为「检查未完成」，不会据此认定违规`,
        { code: e.code, what }) };
  }
  throw e;
}

export { VERDICT };
