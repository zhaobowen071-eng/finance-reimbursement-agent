// budget.js · 预算预占、承接与释放（第十章 / F15）
// 责任人 C   版本 V1.0   日期 2026-10-18
// 权威口径（《完整业务逻辑》第十章，逐字对应）
//   当前可用预算   = 预算总额 − 已使用预算 − 有效预占预算
//   有效预占       = amount_cents − used_cents − released_cents
//   本次新增预算需求 = 本次待覆盖费用 − 可分配给本单的同事项既有预占
//   既有预占的分配额不得超过本次待覆盖费用，也不得超过该事项尚未分配的有效预占。
//   分配关系需要记录并防止被两张单重复承接。
// 必须分开的两个计算（第十章「必须分开的两个计算」）
//   费用 3500 元、备用金冲抵 3000 元、补付 500 元时，预算覆盖的是 3500 元，
//   不是 500 元。只有原事项已有 3000 元有效预占，才可以仅新增 500 元；
//   没有原预占时必须按 3500 元检查预算，不能只检查补付的 500 元。
//   → 因此本文件的入参一律是「本次待覆盖费用 expenseCents」，
//     而不是补付金额；调用方传错会被 test/unit/budget.test.js 直接拦下。
// 「可承接池」只减 ACTIVE 分配
//   分配转 CONFIRMED 的同时，原预占的 used_cents 会等额增加，
//   有效预占本身已经扣掉了这部分；若再把 CONFIRMED 减一次就是重复扣减。

import { assertCents, assertNonNegativeCents, formatCentsDisplay } from '../domain/money.js';
import { missingInfo, notSatisfied, pass } from '../domain/verdict.js';

/** 预算状态：只有 OPEN 才接受新增占用。FROZEN 是明确的失败样例（种子数据 BG2026-DEV-TRAIN）。 */
export const BUDGET_STATUS = Object.freeze({ OPEN: 'OPEN', FROZEN: 'FROZEN', CLOSED: 'CLOSED' });

/**
 * 有效预占 = amount − used − released
 * @param {{amountCents:number, usedCents:number, releasedCents:number}} o
 * @returns {number}
 */
export function effectiveOccupation(o) {
  const amount = assertNonNegativeCents(o.amountCents, '预占金额');
  const used = assertNonNegativeCents(o.usedCents ?? 0, '预占已使用');
  const released = assertNonNegativeCents(o.releasedCents ?? 0, '预占已释放');
  if (used + released > amount) {
    throw new Error(`预占数据非法：used(${used}) + released(${released}) > amount(${amount})`);
  }
  return amount - used - released;
}

/**
 * 当前可用预算 = 总额 − 已使用 − 有效预占
 * @param {{totalCents:number, usedCents:number, occupiedCents:number}} b
 * @returns {number} 可能为负（负数说明历史数据已超占，属异常，须对账）
 */
export function computeAvailable(b) {
  const total = assertNonNegativeCents(b.totalCents, '预算总额');
  const used = assertNonNegativeCents(b.usedCents, '已使用预算');
  const occupied = assertNonNegativeCents(b.occupiedCents, '有效预占预算');
  return total - used - occupied;
}

/**
 * 计算某事项的可承接池：逐笔预占的有效额度，扣掉已经被别的单 ACTIVE 承接的部分。
 *
 * @param {Array<{occNo:string, amountCents:number, usedCents:number, releasedCents:number,
 *                occStatus:string}>} occupations 该事项下的预占记录
 * @param {Array<{srcOccNo:string, amountCents:number, assignStatus:string,
 *                dstBizType?:string, dstBizNo?:string}>} assignments 该事项下的承接分配
 * @param {string} [selfBizNo] 本单单号：本单已有的 ACTIVE 分配要加回池子（重算场景）
 * @returns {{poolCents:number, perOcc:Array<{occNo:string, effectiveCents:number,
 *            activeAssignedCents:number, assignableCents:number}>}}
 */
export function assignablePool(occupations, assignments, selfBizNo = null) {
  const actives = (assignments ?? []).filter((a) => a.assignStatus === 'ACTIVE');
  const perOcc = [];
  let pool = 0;
  for (const o of occupations ?? []) {
    if (o.occStatus !== 'OCCUPIED' && o.occStatus !== 'PART_USED') continue;   // 已释放/已确认不参与
    const eff = effectiveOccupation(o);
    let assigned = 0;
    for (const a of actives) {
      if (a.srcOccNo !== o.occNo) continue;
      if (selfBizNo && a.dstBizNo === selfBizNo) continue;   // 本单自己的分配不算「被占用」
      assigned += assertNonNegativeCents(a.amountCents, '承接分配金额');
    }
    const assignableCents = Math.max(0, eff - assigned);
    perOcc.push({ occNo: o.occNo, effectiveCents: eff, activeAssignedCents: assigned, assignableCents });
    pool += assignableCents;
  }
  return { poolCents: pool, perOcc };
}

/**
 * 生成承接分配方案（确定性贪心，按 occNo 升序，保证同输入同输出，可复现）。
 * 分配额同时受两个上限约束：本次待覆盖费用、该笔预占的可承接余额。
 *
 * @param {Array<{occNo:string, assignableCents:number}>} perOcc assignablePool().perOcc
 * @param {number} expenseCents 本次待覆盖费用
 * @returns {{plan:Array<{srcOccNo:string, amountCents:number}>, inheritCents:number,
 *            newDemandCents:number, shortfallCents:number}}
 */
export function planInheritance(perOcc, expenseCents) {
  const need0 = assertNonNegativeCents(expenseCents, '本次待覆盖费用');
  let remain = need0;
  const plan = [];
  for (const o of [...(perOcc ?? [])].sort((a, b) => String(a.occNo).localeCompare(String(b.occNo)))) {
    if (remain <= 0) break;
    const take = Math.min(remain, o.assignableCents);
    if (take <= 0) continue;
    plan.push({ srcOccNo: o.occNo, amountCents: take });
    remain -= take;
  }
  const inheritCents = need0 - remain;
  return {
    plan,
    inheritCents,
    newDemandCents: remain,          // 本次新增预算需求 = 待覆盖费用 − 可承接既有预占
    shortfallCents: remain,
  };
}

/**
 * 预算影响预测（PREVIEW 语义，纯计算）。
 *
 * @param {object} p
 * @param {number} p.expenseCents      本次待覆盖费用（全额，不是补付额）
 * @param {number} p.totalCents        预算总额
 * @param {number} p.usedCents         已使用预算
 * @param {number} p.occupiedCents     有效预占预算（全预算范围）
 * @param {number} p.poolCents         本事项可承接池（assignablePool().poolCents）
 * @param {string} [p.budgetStatus]    OPEN/FROZEN/CLOSED
 * @param {string} [p.budgetCode]
 * @returns {{availableCents:number, inheritCents:number, newDemandCents:number,
 *            gapCents:number, verdict:object}}
 */
export function planBudget(p) {
  const expense = assertNonNegativeCents(p.expenseCents, '本次待覆盖费用');
  const available = computeAvailable(p);
  const pool = assertNonNegativeCents(p.poolCents ?? 0, '可承接池');
  const inheritCents = Math.min(expense, pool);
  const newDemandCents = expense - inheritCents;
  const gapCents = newDemandCents - available;
  const status = p.budgetStatus ?? BUDGET_STATUS.OPEN;
  const code = p.budgetCode ?? '预算';

  const ev = {
    formula: '当前可用 = 总额 − 已使用 − 有效预占；新增需求 = 待覆盖费用 − 可承接既有预占',
    budgetCode: code,
    budgetStatus: status,
    totalCents: p.totalCents,
    usedCents: p.usedCents,
    occupiedCents: p.occupiedCents,
    availableCents: available,
    expenseCents: expense,
    poolCents: pool,
    inheritCents,
    newDemandCents,
    gapCents: gapCents > 0 ? gapCents : 0,
  };

  if (status !== BUDGET_STATUS.OPEN) {
    return { availableCents: available, inheritCents: 0, newDemandCents: expense, gapCents: expense,
      verdict: notSatisfied(
        `预算 ${code} 当前状态为 ${status}，不接受新增占用；本次待覆盖 ${formatCentsDisplay(expense)}`, ev) };
  }
  if (available < 0) {
    return { availableCents: available, inheritCents, newDemandCents, gapCents,
      verdict: notSatisfied(
        `预算 ${code} 可用额度为 ${formatCentsDisplay(available)}（已出现负数），` +
        `属历史超占异常，须先对账，本次不得新增占用`, ev) };
  }
  if (gapCents > 0) {
    return { availableCents: available, inheritCents, newDemandCents, gapCents,
      verdict: notSatisfied(
        `预算缺口 ${formatCentsDisplay(gapCents)}：本次待覆盖费用 ${formatCentsDisplay(expense)}，` +
        `可承接同事项既有预占 ${formatCentsDisplay(inheritCents)}，` +
        `新增需求 ${formatCentsDisplay(newDemandCents)}，当前可用 ${formatCentsDisplay(available)}`, ev) };
  }
  if (expense === 0) {
    return { availableCents: available, inheritCents: 0, newDemandCents: 0, gapCents: 0,
      verdict: missingInfo('本次待覆盖费用为 0，请先确认批准金额后再做预算测算', ev) };
  }
  return { availableCents: available, inheritCents, newDemandCents, gapCents: 0,
    verdict: pass(
      `预算 ${code} 可用 ${formatCentsDisplay(available)}：承接同事项既有预占 ` +
      `${formatCentsDisplay(inheritCents)}，新增占用 ${formatCentsDisplay(newDemandCents)}，` +
      `占用后剩余 ${formatCentsDisplay(available - newDemandCents)}`, ev) };
}

/**
 * 承接分配的硬校验：分配额不得超过本次待覆盖费用，
 * 也不得超过该笔预占尚未分配的有效额度；同一原预占对同一目标单只能分配一次。
 *
 * @param {object} p
 * @param {Array<{srcOccNo:string, amountCents:number}>} p.plan
 * @param {number} p.expenseCents
 * @param {Array<{occNo:string, assignableCents:number}>} p.perOcc
 * @param {Array<{srcOccNo:string, dstBizNo:string, assignStatus:string}>} [p.existing] 已存在的分配
 * @param {string} p.bizNo
 * @returns {{ok:boolean, errors:string[]}}
 */
export function validateAssignments(p) {
  const errors = [];
  const expense = assertNonNegativeCents(p.expenseCents, '本次待覆盖费用');
  const plan = p.plan ?? [];
  let total = 0;
  const bySrc = new Map();
  for (const a of plan) {
    const amt = assertNonNegativeCents(a.amountCents, '承接分配金额');
    total += amt;
    bySrc.set(a.srcOccNo, (bySrc.get(a.srcOccNo) ?? 0) + amt);
  }
  if (total > expense) {
    errors.push(`承接分配合计 ${total} 超过本次待覆盖费用 ${expense}`);
  }
  for (const [srcOccNo, amt] of bySrc) {
    const occ = (p.perOcc ?? []).find((o) => o.occNo === srcOccNo);
    if (!occ) { errors.push(`原预占 ${srcOccNo} 不在本事项可承接范围内`); continue; }
    if (amt > occ.assignableCents) {
      errors.push(`对原预占 ${srcOccNo} 的分配 ${amt} 超过其尚未分配的有效额度 ${occ.assignableCents}`);
    }
  }
  for (const e of p.existing ?? []) {
    if (e.assignStatus !== 'ACTIVE') continue;
    if (e.dstBizNo !== p.bizNo) continue;
    if (bySrc.has(e.srcOccNo)) {
      errors.push(`原预占 ${e.srcOccNo} 对本单 ${p.bizNo} 已有 ACTIVE 分配，不能重复承接`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 释放方案：退回补正/撤回/驳回时，释放本单新增预占，
 * 并把本单从原事项取得的承接分配归还原池（原预占本身不删除）。
 *
 * @param {object} p
 * @param {{amountCents:number, usedCents:number, releasedCents:number}} p.selfOccupation 本单新增预占
 * @param {Array<{srcOccNo:string, amountCents:number, assignStatus:string}>} p.selfAssignments
 * @returns {{releaseCents:number, keepUsedCents:number, returnCents:number,
 *            newSelfStatus:string}}
 */
export function planRelease(p) {
  const amount = assertNonNegativeCents(p.selfOccupation?.amountCents ?? 0, '本单预占金额');
  const used = assertNonNegativeCents(p.selfOccupation?.usedCents ?? 0, '本单预占已使用');
  const released = assertNonNegativeCents(p.selfOccupation?.releasedCents ?? 0, '本单预占已释放');
  const releaseCents = amount - used - released;      // 只能释放尚未生效的部分
  const returnCents = (p.selfAssignments ?? [])
    .filter((a) => a.assignStatus === 'ACTIVE')
    .reduce((s, a) => s + assertNonNegativeCents(a.amountCents, '承接分配金额'), 0);
  return {
    releaseCents,
    keepUsedCents: used,                              // 已转「已使用」的部分不能退回
    returnCents,
    newSelfStatus: used > 0 ? 'PART_USED' : 'RELEASED',
  };
}

/** 供页面展示的预算摘要（元）。 */
export function budgetSummary(b) {
  return {
    total: formatCentsDisplay(b.totalCents),
    used: formatCentsDisplay(b.usedCents),
    occupied: formatCentsDisplay(b.occupiedCents),
    available: formatCentsDisplay(b.availableCents),
  };
}

export { assertCents };
