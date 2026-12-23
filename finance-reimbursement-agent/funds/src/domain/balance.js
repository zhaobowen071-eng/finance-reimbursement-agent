// balance.js · 备用金金额不变量（第九章）
// 责任人 C   版本 V1.0   日期 2026-10-18
// 权威口径（《完整业务逻辑》第九章，逐字对应）
//   符号：E 批准金额  P 实际发放  W 已核销  R 已确认还款
//         H 冲抵占用  F 还款冻结  O 本次冲抵
//   未结清余额   = P − W − R
//   当前可冲抵   = P − W − R − H − F
//   本次补付     = E − O
//   O ≤ E，且 O ≤ 本单可用额度
//   本单可用额度 = 当前可冲抵余额 + 本单有效占用(H)
//   上述余额和占用保持非负；同一金额不能同时记为核销和还款。
//   实际核销同步释放对应占用，不能再次扣减本单预留额。
// 实现约定
//   · 本文件全部是纯函数，不碰数据库，便于单元测试逐一覆盖第九章算例；
//   · 数据库侧有 v_adv_balance 视图给出同样口径的聚合结果，两者由
//     test/unit/balance-view-parity.test.js 做一致性断言（防止口径漂移）；
//   · 「本单有效占用」只算本单自己的在途占用，别人单的占用仍然扣在可冲抵里。

import {
  assertCents,
  assertNonNegativeCents,
  formatCentsDisplay,
  minCents,
  subCents,
} from '../domain/money.js';
import { VERDICT, missingInfo, notSatisfied, pass } from '../domain/verdict.js';

/**
 * 未结清余额 = P − W − R；当前可冲抵 = P − W − R − H − F
 * @param {{disbursedCents:number, writeoffCents:number, repaidCents:number,
 *          offsetOccCents:number, repayFreezeCents:number}} p
 * @returns {{unsettledCents:number, offsettableCents:number}}
 */
export function computeBalance(p) {
  const P = assertNonNegativeCents(p.disbursedCents, '实际发放 P');
  const W = assertNonNegativeCents(p.writeoffCents, '已核销 W');
  const R = assertNonNegativeCents(p.repaidCents, '已确认还款 R');
  const H = assertNonNegativeCents(p.offsetOccCents, '冲抵占用 H');
  const F = assertNonNegativeCents(p.repayFreezeCents, '还款冻结 F');

  const unsettledCents = subCents(subCents(P, W, '未结清余额'), R, '未结清余额');
  const offsettableCents = subCents(subCents(unsettledCents, H, '当前可冲抵'), F, '当前可冲抵');
  return { unsettledCents, offsettableCents };
}

/**
 * 本单可用额度 = 当前可冲抵余额 + 本单有效占用。
 * 「+ 本单有效占用」这一步很关键：本单在正式提交时已经预留了 H，
 * 结算时如果不再加回来，就会把自己预留的额度当成别人的占用扣掉，
 * 导致明明能全额冲抵却算出补付。
 *
 * @param {number} offsettableCents 当前可冲抵余额（可为负，负数表示已被超额占用）
 * @param {number} ownOccupationCents 本单在途占用
 * @returns {number}
 */
export function docQuota(offsettableCents, ownOccupationCents) {
  assertCents(offsettableCents, '当前可冲抵余额');
  assertNonNegativeCents(ownOccupationCents, '本单有效占用');
  return offsettableCents + ownOccupationCents;
}

/**
 * 测算本次冲抵 O 与补付金额（PREVIEW 语义，纯计算不落库）。
 *
 * @param {object} p
 * @param {number} p.expenseApprovedCents E 批准金额
 * @param {number} p.disbursedCents      P
 * @param {number} p.writeoffCents       W
 * @param {number} p.repaidCents         R
 * @param {number} p.offsetOccCents      H（全事项在途占用合计）
 * @param {number} p.repayFreezeCents    F
 * @param {number} [p.ownOccupationCents] 本单自己的在途占用（H 的一部分）
 * @returns {{E:number,O:number,supplementCents:number,unsettledCents:number,
 *            offsettableCents:number,docQuotaCents:number,ownOccupationCents:number,
 *            mode:string, verdict:object}}
 */
export function planOffset(p) {
  const E = assertNonNegativeCents(p.expenseApprovedCents, '批准金额 E');
  const own = assertNonNegativeCents(p.ownOccupationCents ?? 0, '本单有效占用');
  const bal = computeBalance(p);
  const quota = docQuota(bal.offsettableCents, own);

  // O = min(E, 本单可用额度)；额度为负时按 0 处理（不允许出现负冲抵）
  const O = quota > 0 ? minCents(E, quota, '本次冲抵 O') : 0;
  const supplementCents = subCents(E, O, '本次补付金额');

  const mode = O === E ? 'FULL_OFFSET' : (O === 0 ? 'NO_OFFSET' : 'PART_OFFSET');

  return {
    E,
    O,
    supplementCents,
    unsettledCents: bal.unsettledCents,
    offsettableCents: bal.offsettableCents,
    ownOccupationCents: own,
    docQuotaCents: quota,
    mode,
    verdict: explainOffset({ E, O, supplementCents, quota, bal, own, mode }),
  };
}

/** 给报销人看的解释：说清用了哪笔钱、为什么补付这么多。 */
function explainOffset({ E, O, supplementCents, quota, bal, own, mode }) {
  const ev = {
    formula: '未结清 = P−W−R；当前可冲抵 = P−W−R−H−F；本单可用额度 = 当前可冲抵 + 本单有效占用；补付 = E−O',
    P: undefined, W: undefined, R: undefined, H: undefined, F: undefined,
    unsettledCents: bal.unsettledCents,
    offsettableCents: bal.offsettableCents,
    ownOccupationCents: own,
    docQuotaCents: quota,
  };
  if (bal.unsettledCents < 0) {
    return notSatisfied(
      `未结清余额为 ${formatCentsDisplay(bal.unsettledCents)}，账目已出现负余额，` +
      `属异常数据，须先对账再处理本单`, ev);
  }
  if (E === 0) {
    return missingInfo('批准金额 E 为 0，无法测算冲抵与补付，请先确认审批结果', ev);
  }
  if (mode === 'FULL_OFFSET') {
    return pass(
      `本次费用 ${formatCentsDisplay(E)} 可全额用备用金冲抵，无需补付` +
      (own > 0 ? `（含本单已预留占用 ${formatCentsDisplay(own)}）` : ''), ev);
  }
  if (mode === 'NO_OFFSET') {
    return notSatisfied(
      `本单可用额度为 ${formatCentsDisplay(quota)}，无法冲抵任何费用，` +
      `全部 ${formatCentsDisplay(E)} 需另行补付`, ev);
  }
  return pass(
    `本次冲抵 ${formatCentsDisplay(O)}，补付 ${formatCentsDisplay(supplementCents)}` +
    `（E ${formatCentsDisplay(E)} − O ${formatCentsDisplay(O)}）；` +
    `本单可用额度 ${formatCentsDisplay(quota)}`, ev);
}

/**
 * 正式核销前的硬校验。任何一条不满足都必须整笔回滚，
 * 不允许「先记一部分、剩下的以后再说」。
 *
 * @param {object} p 同 planOffset 入参，另加 offsetCents
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateWriteoff(p) {
  const errors = [];
  const E = p.expenseApprovedCents;
  const O = p.offsetCents;
  const bal = computeBalance(p);
  const own = p.ownOccupationCents ?? 0;
  const quota = docQuota(bal.offsettableCents, own);

  if (!Number.isSafeInteger(E) || E < 0) errors.push('批准金额 E 非法（须为非负整数分）');
  if (!Number.isSafeInteger(O) || O < 0) errors.push('冲抵金额 O 非法（须为非负整数分）');
  if (Number.isSafeInteger(E) && Number.isSafeInteger(O) && O > E) {
    errors.push(`冲抵 O(${O}) 不得超过批准金额 E(${E})`);
  }
  if (Number.isSafeInteger(O) && O > quota) {
    errors.push(`冲抵 O(${O}) 超过本单可用额度(${quota}) = 当前可冲抵(${bal.offsettableCents}) + 本单有效占用(${own})`);
  }
  if (bal.unsettledCents < 0) errors.push(`未结清余额为负(${bal.unsettledCents})，须先对账`);
  if (Number.isSafeInteger(E) && Number.isSafeInteger(O) && E - O < 0) {
    errors.push('补付金额为负');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 「同一金额不能同时记为核销和还款」的一致性检查。
 * 校验的是台账事实：W + R 不得超过 P（已发的钱不可能既被核销又被还回来还超发）。
 * 允许 W + R < P（还剩余额待处理），也允许等于（结清）。
 *
 * @param {{disbursedCents:number, writeoffCents:number, repaidCents:number}} p
 * @returns {{ok:boolean, message:string}}
 */
export function checkNoDoubleCounting(p) {
  const P = assertNonNegativeCents(p.disbursedCents, '实际发放 P');
  const W = assertNonNegativeCents(p.writeoffCents, '已核销 W');
  const R = assertNonNegativeCents(p.repaidCents, '已确认还款 R');
  const ok = W + R <= P;
  return {
    ok,
    message: ok
      ? `W(${W}) + R(${R}) ≤ P(${P})，未出现同一金额既核销又还款`
      : `W(${W}) + R(${R}) > P(${P})，存在同一笔钱被同时记为核销和还款，须进入对账`,
  };
}

/**
 * 还款冻结校验：拟还金额不得超过「可退余额」= 未结清 − 已在途冻结。
 * 普通还款申请不得再次使用已被其他有效单据占用的金额（第八章）。
 *
 * @param {{amountCents:number, unsettledCents:number, repayFreezeCents:number, offsetOccCents:number}} p
 * @returns {{ok:boolean, availableCents:number, verdict:object}}
 */
export function planRepayment(p) {
  const amount = assertCents(p.amountCents, '拟还金额');
  const unsettled = assertCents(p.unsettledCents, '未结清余额');
  const freeze = assertNonNegativeCents(p.repayFreezeCents, '还款冻结 F');
  const occ = assertNonNegativeCents(p.offsetOccCents, '冲抵占用 H');

  // 可退余额：从未结清中再扣除在途冻结与已被费用单预留的冲抵占用，
  // 否则同一笔钱会既被还款冻结又被报销冲抵。
  const available = unsettled - freeze - occ;
  const ev = {
    formula: '可退余额 = 未结清(P−W−R) − 在途还款冻结 F − 在途冲抵占用 H',
    unsettledCents: unsettled, repayFreezeCents: freeze, offsetOccCents: occ,
    availableCents: available,
  };
  if (amount <= 0) {
    return { ok: false, availableCents: available,
      verdict: missingInfo('拟还金额必须大于 0', ev) };
  }
  if (amount > available) {
    return { ok: false, availableCents: available,
      verdict: notSatisfied(
        `拟还 ${formatCentsDisplay(amount)} 超过可退余额 ${formatCentsDisplay(available)}` +
        `（未结清 ${formatCentsDisplay(unsettled)}，已被在途冻结 ${formatCentsDisplay(freeze)}、` +
        `已被费用单预留 ${formatCentsDisplay(occ)}）`, ev) };
  }
  return { ok: true, availableCents: available,
    verdict: pass(`可提交还款 ${formatCentsDisplay(amount)}，提交后冻结同额可冲抵余额；` +
                  `到账确认前不减少已领余额`, ev) };
}

/** 供页面展示的余额摘要（元）。 */
export function balanceSummary(b) {
  return {
    disbursed: formatCentsDisplay(b.disbursedCents),
    writeoff: formatCentsDisplay(b.writeoffCents),
    repaid: formatCentsDisplay(b.repaidCents),
    offsetOcc: formatCentsDisplay(b.offsetOccCents),
    repayFreeze: formatCentsDisplay(b.repayFreezeCents),
    unsettled: formatCentsDisplay(b.unsettledCents),
    offsettable: formatCentsDisplay(b.offsettableCents),
  };
}

export { VERDICT };
