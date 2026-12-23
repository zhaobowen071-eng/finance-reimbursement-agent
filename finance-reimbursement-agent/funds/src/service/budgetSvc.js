// budgetSvc.js · F15 预算预占及释放（含对 A/B/D 的预算查询与计算接口）
// 责任人 C   版本 V1.0   日期 2026-10-18
// 权威口径（《完整业务逻辑》第十章，逐字对应）
//   当前可用预算     = 预算总额 − 已使用预算 − 有效预占预算
//   有效预占         = amount_cents − used_cents − released_cents
//   本次新增预算需求 = 本次待覆盖费用 − 可分配给本单的同事项既有预占
//   既有预占的分配额不得超过本次待覆盖费用，也不得超过该事项尚未分配的有效预占；
//   分配关系需要记录并防止被两张单重复承接。
// 「必须分开的两个计算」（第十章）
//   费用 3500、备用金冲抵 3000、补付 500 时，预算覆盖的是 3500，不是 500。
//   → 本文件所有入参一律是 expenseCents（本次待覆盖费用全额），
//     传入补付金额会被 validateAssignments / planBudget 的不一致检查拦下。
// 两类函数必须分清（第十七章第 2 步「受控事务中重读动态数据」）：
//   · forecast()      —— PREVIEW，只读，算给人看，可以在预审页面反复调用；
//   · *InTx()         —— 必须在调用方已开启的写事务里执行，会重新读取预算、
//                        预占与分配，再按同一套纯函数计算后落库；
//                        绝不复用 forecast() 的结果，避免用陈旧数据写库。

import { guarded } from '../db/database.js';
import {
  conditionalUpdate,
  idempotent,
  nextBizNo,
  withReadTransaction,
  writeOpLog,
} from '../db/tx.js';
import { AppError, StateError } from '../domain/errors.js';
import { exposeMoney, formatCents, formatCentsDisplay } from '../domain/money.js';
import { OP_SEMANTICS } from '../domain/dict.js';
import {
  assignablePool,
  budgetSummary,
  computeAvailable,
  effectiveOccupation,
  planBudget,
  planInheritance,
  planRelease,
  validateAssignments,
} from '../domain/budget.js';
import { missingInfo, notSatisfied, pass, undetermined } from '../domain/verdict.js';
import {
  QueryBuilder,
  enforcePolicy,
  normalizePage,
  resolveOperator,
  row,
  rows,
  writeTx,
  yuanToCentsFilter,
} from '../service/common.js';
import { nowIso } from '../config.js';

/** 接口语义声明（第十章交接约定：每个接口都要说清自己是哪一种语义）。 */
export const SEMANTICS = Object.freeze({
  getBudget: OP_SEMANTICS.QUERY,
  listBudgets: OP_SEMANTICS.QUERY,
  listOccupations: OP_SEMANTICS.QUERY,
  forecast: OP_SEMANTICS.PREVIEW,
  occupy: OP_SEMANTICS.OCCUPY,
  release: OP_SEMANTICS.OCCUPY,
  confirmExpense: OP_SEMANTICS.CONFIRM,
  reverseConfirm: OP_SEMANTICS.CONFIRM,
});

const BUDGET_COLUMNS = `budget_id, budget_code, budget_name, dept_code, project_code,
       subject_code, fiscal_year, period_from, period_to, currency, budget_status,
       budget_version, budget_updated_at, total_cents, used_cents, occupied_cents,
       matter_occupied_cents, available_cents`;

// 一、查询（QUERY）

/**
 * 查询单个预算的额度与当前可用。
 * 供 D 的审核编排、A/B 的费用单页面调用（第十五章「预算与决策延迟」数据源）。
 *
 * @param {string|number} key budget_code 或 budget_id
 * @returns {{ok:boolean, verdict:object, data:object|null}}
 */
export function getBudget(key) {
  if (key === undefined || key === null || String(key).trim() === '') {
    return { ok: false, data: null, verdict: missingInfo('缺少预算编号 budgetCode 或预算主键 budgetId') };
  }
  try {
    return guarded(() => withReadTransaction((db) => {
      const k = String(key).trim();
      const b = row(db.prepare(
        `SELECT ${BUDGET_COLUMNS} FROM v_bud_available WHERE budget_code = ? OR CAST(budget_id AS TEXT) = ?`)
        .get(k, k));
      if (!b) {
        return { ok: false, data: null,
          verdict: notSatisfied(`预算 ${key} 不存在`, { key }) };
      }
      return {
        ok: true,
        verdict: b.budgetStatus === 'OPEN'
          ? pass(`预算 ${b.budgetCode} 状态 OPEN，当前可用 ${formatCentsDisplay(b.availableCents)}`,
              { budgetVersion: b.budgetVersion, readAt: b.budgetUpdatedAt })
          : notSatisfied(`预算 ${b.budgetCode} 状态为 ${b.budgetStatus}，不接受新增占用`,
              { budgetVersion: b.budgetVersion, readAt: b.budgetUpdatedAt }),
        data: {
          ...exposeMoney(b),
          summary: budgetSummary(b),
          formula: '当前可用 = 预算总额 − 已使用预算 − 有效预占预算',
          readAt: nowIso(),
        },
      };
    }), '预算额度查询');
  } catch (e) {
    return undeterminedBudget(e, '预算额度查询');
  }
}

/**
 * 预算台账列表（P09/P10 下拉与预算看板共用）。
 * 组合条件：deptCode、subjectCode、fiscalYear、budgetStatus（下拉）、
 *          budgetKeyword（文本）、availableMin/availableMax（数值）。
 */
export function listBudgets(filter = {}, pageOpt = {}) {
  try {
    return guarded(() => withReadTransaction((db) => {
      const qb = new QueryBuilder(`SELECT ${BUDGET_COLUMNS} FROM v_bud_available`,
        { countSql: 'SELECT COUNT(*) AS total FROM v_bud_available' });
      qb.likeAny(['budget_code', 'budget_name'], filter.budgetKeyword);
      qb.eq('dept_code', filter.deptCode);
      qb.eq('subject_code', filter.subjectCode);
      qb.eq('budget_status', filter.budgetStatus);
      if (filter.fiscalYear) qb.raw('fiscal_year = ?', [Number.parseInt(filter.fiscalYear, 10)]);
      if (filter.availableMin !== undefined && filter.availableMin !== '') {
        qb.gte('available_cents', yuanToCentsFilter(filter.availableMin, '可用下限'), '可用下限');
      }
      if (filter.availableMax !== undefined && filter.availableMax !== '') {
        qb.lte('available_cents', yuanToCentsFilter(filter.availableMax, '可用上限'), '可用上限');
      }
      qb.order('ORDER BY budget_code ASC');
      const res = qb.page(db, normalizePage(pageOpt));
      res.items = res.items.map((b) => ({ ...exposeMoney(b), summary: budgetSummary(b) }));
      res.ok = true;
      res.echo = echoBudgetFilters(filter);
      return res;
    }), '预算台账查询');
  } catch (e) {
    const r = undeterminedBudget(e, '预算台账查询');
    return { ...r, items: [], pagination: null, echo: echoBudgetFilters(filter) };
  }
}

/** 某预算或某事项下的预占明细，用于页面展示「这份额度被谁占了」。 */
export function listOccupations(filter = {}) {
  try {
    return guarded(() => withReadTransaction((db) => {
      const qb = new QueryBuilder(
        `SELECT o.occ_no, o.budget_id, b.budget_code, o.matter_no, o.biz_type, o.biz_no,
                o.amount_cents, o.used_cents, o.released_cents, o.occ_status, o.occ_kind,
                o.source_note, o.version, o.updated_at,
                (o.amount_cents - o.used_cents - o.released_cents) AS effective_cents,
                COALESCE((SELECT SUM(a.amount_cents) FROM bud_occ_assignment a
                           WHERE a.src_occ_no = o.occ_no AND a.assign_status='ACTIVE'), 0) AS active_assigned_cents
           FROM bud_occupation o JOIN bud_budget b ON b.budget_id = o.budget_id`);
      qb.eq('o.matter_no', filter.matterNo);
      qb.eq('b.budget_code', filter.budgetCode);
      qb.eq('o.biz_no', filter.bizNo);
      qb.eq('o.occ_status', filter.occStatus);
      // occ_kind 下拉：NORMAL 正常预占 / REVERSE 红字预占（核销冲正补记）。
      // 页面必须能把红字行单独标出来，否则看台账的人会以为「同一张单占了两次预算」。
      qb.eq('o.occ_kind', filter.occKind);
      qb.order('ORDER BY o.occ_no ASC');
      const list = exposeMoney(qb.all(db)).map((o) => ({
        ...o,
        // 文案里用 o.amount（红字预占的记账金额 = 本次回冲额），不用 o.effective：
        // 红字行被重新核销后 occ_status 转 CONFIRMED，effective = amount − used − released
        // 恰好归零，打印它会显示「把 0.00 的额度挂回本单」，台账上看不出这一行当初
        // 补记了多少钱，属于误导性文案。两个数都给出，才既能看懂又能对账。
        kindNote: o.occKind === 'REVERSE'
          ? `红字预占：核销冲正补记 ${o.amount}（当前仍占用 ${o.effective}），` +
            `把这笔额度重新挂回本单；原 CONFIRMED 预占留档不动`
          : '正常预占：由单据正式提交建立',
      }));
      return { ok: true, count: list.length, data: list, readAt: nowIso(),
        verdict: pass(`查询到 ${list.length} 条预占记录`, { count: list.length }) };
    }), '预算预占明细查询');
  } catch (e) {
    const r = undeterminedBudget(e, '预算预占明细查询');
    return { ...r, count: 0, data: [] };
  }
}

// 二、测算（PREVIEW，只读，不落任何占用）

/**
 * 预算影响预测：本次待覆盖费用会承接多少既有预占、需要新增多少、够不够。
 * P10/P11 页面与 D 的审核编排都调用它；预审阶段只允许调这一个，不许调 occupy。
 *
 * @param {object} p
 * @param {string} [p.matterNo]   业务事项（承接既有预占必须同事项）
 * @param {string|number} [p.budgetId] 指定预算；不传则由事项带出
 * @param {string} p.bizType      DAILY / TRAVEL / ADVANCE
 * @param {string} p.bizNo        本次单据号（重算时要把本单已有的分配加回池子）
 * @param {number|string} p.expenseCents 本次待覆盖费用（全额，整数分）
 * @returns {{ok:boolean, verdict:object, data:object|null}}
 */
export function forecast(p) {
  try {
    return guarded(() => withReadTransaction((db) => {
      const snap = readPlanSnapshot(db, p);
      if (snap.error) return { ok: false, data: null, verdict: snap.error };
      const plan = planBudget({
        expenseCents: snap.expenseCents,
        totalCents: snap.budget.totalCents,
        usedCents: snap.budget.usedCents,
        occupiedCents: snap.budget.occupiedCents,
        poolCents: snap.pool.poolCents,
        budgetStatus: snap.budget.budgetStatus,
        budgetCode: snap.budget.budgetCode,
      });
      // 明细版承接方案（planBudget 只给合计数，页面要逐笔展示）
      const detail = planInheritance(snap.pool.perOcc, snap.expenseCents);
      return {
        ok: true,
        verdict: plan.verdict,
        data: {
          budget: exposeMoney(snap.budget),
          budgetSummary: budgetSummary(snap.budget),
          expenseCents: snap.expenseCents,
          expense: formatCents(snap.expenseCents),
          poolCents: snap.pool.poolCents,
          pool: formatCents(snap.pool.poolCents),
          poolDetail: snap.pool.perOcc.map((o) => ({ ...o, effective: formatCents(o.effectiveCents), assignable: formatCents(o.assignableCents) })),
          inheritPlan: detail.plan.map((a) => ({ ...a, amount: formatCents(a.amountCents) })),
          inheritCents: plan.inheritCents,
          inherit: formatCents(plan.inheritCents),
          newDemandCents: plan.newDemandCents,
          newDemand: formatCents(plan.newDemandCents),
          availableCents: plan.availableCents,
          available: formatCents(plan.availableCents),
          gapCents: Math.max(0, plan.gapCents),
          gap: formatCents(Math.max(0, plan.gapCents)),
          availableAfterCents: plan.availableCents - plan.newDemandCents,
          availableAfter: formatCents(plan.availableCents - plan.newDemandCents),
          semantics: OP_SEMANTICS.PREVIEW,
          note: '测算不落库；正式提交时会在写事务中重新读取预算与预占后重算',
          readAt: nowIso(),
        },
      };
    }), '预算影响测算');
  } catch (e) {
    return undeterminedBudget(e, '预算影响测算');
  }
}

// 三、写操作（OCCUPY / CONFIRM）——必须在写事务内执行

/**
 * 【事务内】为一张单据建立预算预占，并记录承接分配。
 * 调用方必须已经 withTransaction()（BEGIN IMMEDIATE 已取写锁）。
 *
 * 顺序严格对应第十七章第 2~4 步：重读 → 计算 → 同一事务写入。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} p
 * @param {number} p.budgetId
 * @param {string|null} p.matterNo
 * @param {string} p.bizType   ADVANCE / DAILY / TRAVEL
 * @param {string} p.bizNo
 * @param {number} p.expenseCents 本次待覆盖费用（全额）
 * @param {number} [p.bizVersion]
 * @param {string} [p.sourceNote]
 * @param {number|null} [p.operatorEmpId]
 * @param {string} [p.operatorAccount]
 * @returns {{occNo:string|null, assignNos:string[], inheritCents:number,
 *            newDemandCents:number, availableBeforeCents:number, availableAfterCents:number,
 *            plan:Array, budget:object}}
 */
export function occupyInTx(db, p) {
  const snap = readPlanSnapshot(db, p);
  if (snap.error) throw new StateError(snap.error.message, { verdict: snap.error.verdict });

  const budget = snap.budget;
  if (budget.budgetStatus !== 'OPEN') {
    throw new StateError(
      `预算 ${budget.budgetCode} 当前状态为 ${budget.budgetStatus}，不接受新增占用`,
      { budgetCode: budget.budgetCode, budgetStatus: budget.budgetStatus },
      'BUDGET_NOT_OPEN');
  }

  const detail = planInheritance(snap.pool.perOcc, snap.expenseCents);
  const check = validateAssignments({
    plan: detail.plan,
    expenseCents: snap.expenseCents,
    perOcc: snap.pool.perOcc,
    existing: snap.existingAssignments,
    bizNo: p.bizNo,
  });
  if (!check.ok) {
    throw new StateError(`承接分配校验失败：${check.errors.join('；')}`, { errors: check.errors });
  }

  const availableBefore = computeAvailable(budget);
  const gap = detail.newDemandCents - availableBefore;
  if (gap > 0) {
    // 预算不足是「明确不满足」，不是并发冲突：文案要让报销人知道差多少、去哪补。
    // 错误码单独给 BUDGET_INSUFFICIENT（不是笼统的 STATUS_ILLEGAL），
    // 因为处置路径不同：这条要找预算管理员调剂或缩减申请，而不是「刷新后重试」。
    throw new StateError(
      `预算不足：${budget.budgetCode} 当前可用 ${formatCentsDisplay(availableBefore)}，` +
      `本次待覆盖费用 ${formatCentsDisplay(snap.expenseCents)}，` +
      `可承接同事项既有预占 ${formatCentsDisplay(detail.inheritCents)}，` +
      `新增需求 ${formatCentsDisplay(detail.newDemandCents)}，缺口 ${formatCentsDisplay(gap)}`,
      { budgetCode: budget.budgetCode, availableCents: availableBefore,
        expenseCents: snap.expenseCents, inheritCents: detail.inheritCents,
        newDemandCents: detail.newDemandCents, gapCents: gap },
      'BUDGET_INSUFFICIENT');
  }

  const at = nowIso();
  let occNo = null;

  // (1) 新增预占：只有「新增需求」部分才占用可分配额度，承接部分不重复占
  if (detail.newDemandCents > 0) {
    occNo = nextBizNo(db, { table: 'bud_occupation', column: 'occ_no', prefix: 'OCC2026' });
    // occ_kind 显式写 'NORMAL'：与冲正时补记的 'REVERSE' 红字预占行区分开。
    // 靠 DEFAULT 也能落对，但显式写出来能让「这一行是正常预占」在代码里可见。
    db.prepare(`INSERT INTO bud_occupation
        (occ_no, budget_id, matter_no, biz_type, biz_no, biz_version, amount_cents,
         used_cents, released_cents, occ_status, occ_kind, source_note, idem_key, created_at, updated_at, version)
        VALUES (?,?,?,?,?,?,?,0,0,'OCCUPIED','NORMAL',?,?,?,?,0)`)
      .run(occNo, budget.budgetId, p.matterNo ?? null, p.bizType, p.bizNo, p.bizVersion ?? 1,
        detail.newDemandCents, p.sourceNote ?? null, p.idemKey ?? null, at, at);
  }

  // (2) 承接分配：落库，防止同一份额度被两张单重复承接（第十章）
  const assignNos = [];
  for (const a of detail.plan) {
    const assignNo = nextBizNo(db, { table: 'bud_occ_assignment', column: 'assign_no', prefix: 'ASG2026' });
    db.prepare(`INSERT INTO bud_occ_assignment
        (assign_no, src_occ_no, dst_biz_type, dst_biz_no, matter_no, amount_cents,
         assign_status, idem_key, created_at, updated_at, version)
        VALUES (?,?,?,?,?,?,'ACTIVE',?,?,?,0)`)
      .run(assignNo, a.srcOccNo, p.bizType, p.bizNo, p.matterNo ?? null, a.amountCents,
        p.idemKey ? `${p.idemKey}:${a.srcOccNo}` : null, at, at);
    assignNos.push(assignNo);
  }

  // (3) 预算行版本号 +1：让其他并发事务的条件更新失败，从而整笔回滚
  conditionalUpdate(db,
    `UPDATE bud_budget SET version = version + 1, updated_at = ? WHERE budget_id = ? AND version = ?`,
    [at, budget.budgetId, budget.budgetVersion],
    { what: `预算 ${budget.budgetCode}` });

  writeOpLog(db, {
    bizType: 'BUD_OCC', bizNo: occNo ?? p.bizNo, action: 'BUDGET_OCCUPY',
    operatorEmpId: p.operatorEmpId ?? null, operatorAccount: p.operatorAccount ?? null,
    beforeStatus: null, afterStatus: 'OCCUPIED', objVersion: 0,
    amountCents: detail.newDemandCents, idemKey: p.idemKey ?? null, result: 'SUCCESS',
    reason: `承接既有预占 ${detail.inheritCents} 分，新增预占 ${detail.newDemandCents} 分`, at,
  });

  return {
    occNo, assignNos,
    inheritCents: detail.inheritCents,
    newDemandCents: detail.newDemandCents,
    availableBeforeCents: availableBefore,
    availableAfterCents: availableBefore - detail.newDemandCents,
    plan: detail.plan,
    budget,
  };
}

/**
 * 【事务内】释放某单据的预算预占，并把承接分配归还原池。
 * 触发场景：退回补正、撤回、驳回、作废（第九章「释放本单新增占用，原预占分配返还原池」）。
 * 已转「已使用」的部分不退（那已经是事实支出）。
 *
 * 为什么用列表而不是单行：核销冲正会按预算补记红字预占行（occ_kind='REVERSE'），
 * 跨预算承接时会有多行同时活着，只释放一行会把其余的额度永久挂在预占里。
 *
 * 冲正之后为什么不允许直接整单作废：
 *   红字预占的金额是「本次费用全额 E」= 本单新增 N + 承接既有 I。
 *   整单作废时只有 N 属于本单，可以退回可用额度；I 属于原备用金事项，
 *   而原承接分配是 CONFIRMED 终态、原事项的可分配池已经在确认时被消耗掉了。
 *   若把 I 也释放回可用额度，这笔钱就既不在预占里、也不在已使用里，
 *   预算可用额度被放大 I —— 同一笔钱可以被再花一次，且这种超发不可逆。
 *   因此这里选择「拒绝并要求对账」，而不是替人猜一个释放金额：
 *   与第九章「多候选或存在歧义时不能任意扣减，必须交人复核」的口径一致。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} p
 * @param {string} p.bizType
 * @param {string} p.bizNo
 * @param {string} [p.reason]
 * @param {number|null} [p.operatorEmpId]
 * @param {string} [p.operatorAccount]
 * @param {string} [p.idemKey]
 */
export function releaseInTx(db, p) {
  const at = nowIso();
  const occList = rows(db.prepare(
    `SELECT o.*, b.budget_code, b.version AS budget_version
       FROM bud_occupation o JOIN bud_budget b ON b.budget_id = o.budget_id
      WHERE o.biz_type = ? AND o.biz_no = ? AND o.occ_status IN ('OCCUPIED','PART_USED')
      ORDER BY o.occ_id ASC`)
    .all(p.bizType, p.bizNo));
  const occ = occList[0] ?? null;
  const assigns = rows(db.prepare(
    `SELECT * FROM bud_occ_assignment WHERE dst_biz_no = ? AND assign_status = 'ACTIVE'`).all(p.bizNo));

  // 闸门：本单存在尚未被重新核销的红字预占 → 说明它刚被冲正过。
  const liveReverse = occList.filter((o) => o.occKind === 'REVERSE');
  if (liveReverse.length > 0) {
    const reverseCents = liveReverse.reduce((s, o) => s + (o.amountCents - o.usedCents - o.releasedCents), 0);
    const inheritedConfirmed = db.prepare(
      `SELECT COALESCE(SUM(amount_cents),0) AS c FROM bud_occ_assignment
        WHERE dst_biz_type = ? AND dst_biz_no = ? AND assign_status = 'CONFIRMED'`)
      .get(p.bizType, p.bizNo).c;
    throw new StateError(
      `单据 ${p.bizNo} 存在核销冲正产生的红字预占 ${liveReverse.map((o) => o.occNo).join('、')}` +
      `（合计 ${formatCentsDisplay(reverseCents)}，其中承接既有预占 ${formatCentsDisplay(inheritedConfirmed)}）；` +
      `整单作废只能退回本单新增的 ${formatCentsDisplay(Math.max(0, reverseCents - inheritedConfirmed))}，` +
      `承接部分属于原备用金事项、原承接分配已是终态，系统不代替对账流程决定它的归属。` +
      `请先完成重新核销，或由对账流程处理后再释放`,
      { bizNo: p.bizNo, reverseOccNos: liveReverse.map((o) => o.occNo),
        reverseCents, inheritedConfirmed,
        ownCents: Math.max(0, reverseCents - inheritedConfirmed) },
      'BUDGET_REVERSE_NEEDS_RECON');
  }

  if (!occ && assigns.length === 0) {
    return { released: false, releaseCents: 0, returnCents: 0, assignNos: [],
      reason: '本单没有需要释放的预占或承接分配' };
  }

  // planRelease 是纯函数，逐行调用后汇总；承接分配的归还额与预占行无关，单独算一次。
  let releaseCents = 0;
  let keepUsedCents = 0;
  for (const o of occList) {
    const pl = planRelease({
      selfOccupation: { amountCents: o.amountCents, usedCents: o.usedCents, releasedCents: o.releasedCents },
      selfAssignments: [],
    });
    if (pl.releaseCents <= 0) continue;
    conditionalUpdate(db,
      `UPDATE bud_occupation
          SET released_cents = released_cents + ?, occ_status = ?, version = version + 1, updated_at = ?
        WHERE occ_no = ? AND version = ?`,
      [pl.releaseCents, pl.newSelfStatus, at, o.occNo, o.version],
      { what: `预算预占 ${o.occNo}` });
    conditionalUpdate(db,
      `UPDATE bud_budget SET version = version + 1, updated_at = ? WHERE budget_id = ? AND version = ?`,
      [at, o.budgetId, o.budgetVersion], { what: `预算 ${o.budgetCode}` });
    releaseCents += pl.releaseCents;
    keepUsedCents += pl.keepUsedCents;
  }
  const returnCents = planRelease({ selfOccupation: null, selfAssignments: assigns }).returnCents;

  const assignNos = [];
  for (const a of assigns) {
    conditionalUpdate(db,
      `UPDATE bud_occ_assignment
          SET assign_status = 'RETURNED', version = version + 1, updated_at = ?
        WHERE assign_id = ? AND version = ?`,
      [at, a.assignId, a.version], { what: `承接分配 ${a.assignNo}` });
    assignNos.push(a.assignNo);
  }

  writeOpLog(db, {
    bizType: 'BUD_OCC', bizNo: occ?.occNo ?? p.bizNo, action: 'BUDGET_RELEASE',
    operatorEmpId: p.operatorEmpId ?? null, operatorAccount: p.operatorAccount ?? null,
    beforeStatus: occ?.occStatus ?? null, afterStatus: occ ? 'RELEASED' : null,
    objVersion: occ ? Number(occ.version) + 1 : null,
    amountCents: releaseCents, idemKey: p.idemKey ?? null, result: 'SUCCESS',
    reason: p.reason ?? `释放预占 ${releaseCents} 分（${occList.length} 行），归还原池 ${returnCents} 分`, at,
  });

  return { released: true, releaseCents, returnCents,
    keepUsedCents, assignNos, occNo: occ?.occNo ?? null, occNos: occList.map((o) => o.occNo) };
}

/**
 * 【事务内】把预占转成「已使用预算」——正式核销/结算时调用（F13 → F15）。
 * 会计口径（第二十章案例可对账）：
 *   · 承接分配转 CONFIRMED，同时原预占 used_cents 等额增加；
 *   · 本单自己的预占 used_cents 等额增加，状态转 CONFIRMED；
 *   · bud_budget.used_cents 增加「本次待覆盖费用全额」= 承接 + 本单新增；
 *   两边同时增加，所以「当前可用」不变，只是从预占变成了实际使用。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} p
 * @param {string} p.bizType
 * @param {string} p.bizNo
 * @param {number} p.expenseCents 本次实际确认的费用全额
 */
export function confirmInTx(db, p) {
  const at = nowIso();
  // 取本单「当前仍然活着」的预占行：
  //   · 首次确认 → occupyInTx 建的 NORMAL 行；
  //   · 冲正后再确认 → reverseConfirmInTx 补记的 REVERSE 红字行（NORMAL 行已是 CONFIRMED 终态）。
  // 两类互斥，正常口径下同一时刻只有一行活着；跨预算承接后冲正会产生多行红字预占，
  // 因此这里按列表处理，逐行分摊「本次费用 − 已承接」，不依赖数据库返回顺序。
  const occList = rows(db.prepare(
    `SELECT o.*, b.budget_code, b.version AS budget_version
       FROM bud_occupation o JOIN bud_budget b ON b.budget_id = o.budget_id
      WHERE o.biz_type = ? AND o.biz_no = ? AND o.occ_status IN ('OCCUPIED','PART_USED')
      ORDER BY o.occ_id ASC`)
    .all(p.bizType, p.bizNo));
  const occ = occList[0] ?? null;
  const assigns = rows(db.prepare(
    `SELECT * FROM bud_occ_assignment WHERE dst_biz_no = ? AND assign_status = 'ACTIVE'`).all(p.bizNo));

  let inherited = 0;
  for (const a of assigns) {
    const src = row(db.prepare(
      `SELECT occ_no, budget_id, amount_cents, used_cents, released_cents, occ_status, version
         FROM bud_occupation WHERE occ_no = ?`).get(a.srcOccNo));
    if (!src) throw new StateError(`承接分配 ${a.assignNo} 指向的原预占 ${a.srcOccNo} 不存在`, {});
    const eff = effectiveOccupation(src);
    if (a.amountCents > eff) {
      throw new StateError(
        `原预占 ${src.occNo} 的有效额度只剩 ${formatCentsDisplay(eff)}，` +
        `不足以确认承接分配 ${formatCentsDisplay(a.amountCents)}`,
        { occNo: src.occNo, effectiveCents: eff, amountCents: a.amountCents });
    }
    const newUsed = src.usedCents + a.amountCents;
    conditionalUpdate(db,
      `UPDATE bud_occupation
          SET used_cents = ?, occ_status = ?, version = version + 1, updated_at = ?
        WHERE occ_no = ? AND version = ?`,
      [newUsed, newUsed >= src.amountCents - src.releasedCents ? 'CONFIRMED' : 'PART_USED',
        at, src.occNo, src.version],
      { what: `原预算预占 ${src.occNo}` });
    conditionalUpdate(db,
      `UPDATE bud_occ_assignment SET assign_status='CONFIRMED', version = version + 1, updated_at = ?
        WHERE assign_id = ? AND version = ?`,
      [at, a.assignId, a.version], { what: `承接分配 ${a.assignNo}` });
    inherited += a.amountCents;
    // 承接部分同样要从「预占」转成「已使用」：原预占的 used_cents 增加了，
    // 有效预占随之减少，若 bud_budget.used_cents 不同步增加，可用额度就会凭空变大。
    // （第二十章案例可对账：承接 800 + 本单 300 = 已使用增加 1100，7000 → 8100）
    bumpBudgetUsed(db, src.budgetId, a.amountCents, at);
  }

  // 本单自己的预占转「已使用」。剩余额度 = 本次费用全额 − 已承接部分，
  // 按 occ_id 升序逐行分摊（通常只有一行；跨预算承接后冲正再确认会有多行红字预占）。
  let ownUsed = 0;
  let remaining = Math.max(0, Number(p.expenseCents) - inherited);
  for (const o of occList) {
    if (remaining <= 0) break;
    const take = Math.min(o.amountCents - o.usedCents - o.releasedCents, remaining);
    if (take <= 0) continue;
    const newUsed = o.usedCents + take;
    conditionalUpdate(db,
      `UPDATE bud_occupation
          SET used_cents = ?, occ_status = ?, version = version + 1, updated_at = ?
        WHERE occ_no = ? AND version = ?`,
      [newUsed, newUsed >= o.amountCents - o.releasedCents ? 'CONFIRMED' : 'PART_USED',
        at, o.occNo, o.version],
      { what: `预算预占 ${o.occNo}` });
    bumpBudgetUsed(db, o.budgetId, take, at);
    ownUsed += take;
    remaining -= take;
  }

  const confirmed = inherited + ownUsed;
  writeOpLog(db, {
    bizType: 'BUD_OCC', bizNo: occ?.occNo ?? p.bizNo, action: 'BUDGET_CONFIRM',
    operatorEmpId: p.operatorEmpId ?? null, operatorAccount: p.operatorAccount ?? null,
    beforeStatus: occ?.occStatus ?? null, afterStatus: occ ? 'CONFIRMED' : null,
    objVersion: occ ? Number(occ.version) + 1 : null,
    amountCents: confirmed, idemKey: p.idemKey ?? null, result: 'SUCCESS',
    reason: `预占转已使用 ${confirmed} 分（承接 ${inherited} + 本单 ${ownUsed}）`, at,
  });

  return { confirmedCents: confirmed, inheritedCents: inherited, ownUsedCents: ownUsed,
    occNo: occ?.occNo ?? null, occNos: occList.map((o) => o.occNo), assignCount: assigns.length };
}

/**
 * 【事务内】核销冲正时的预算回冲（红字冲销）。
 *
 * 为什么不是「把 CONFIRMED 的预占改回 OCCUPIED」：
 *   BUD_OCC_STATUS 与 ASSIGN_STATUS 里 CONFIRMED 都是终态（见 domain/dict.js）。
 *   终态不可逆是刻意的设计——已确认的预占转已使用是既成事实，把它改回去等于篡改台账。
 *   会计上的做法是「红字冲销」：原分录保留，另记一笔反向分录。本函数就是那笔反向分录。
 *
 * 反向分录必须同时动两个数，只动一个就会错账：
 *   确认时：bud_budget.used_cents += E，同时「有效预占」−= E
 *           （原预占 used_cents 增加、本单预占转 CONFIRMED），
 *           所以「当前可用 = 总额 − 已使用 − 有效预占」保持不变。
 *   冲正时：used_cents −= E；若不同时把有效预占加回 E，可用额度就会凭空多出 E
 *           ——预算被「超发」，同一笔钱可以被再花一次。这是本函数最容易写错的地方。
 *   因此除减 used_cents 外，还按预算补记一行 occ_kind='REVERSE' 的红字预占：
 *     · occ_status='OCCUPIED' → 计入 occupied_cents，把可用额度压回确认前的水平；
 *     · matter_no = NULL      → 不进「同事项可分配池」，不会被别的单据当成备用金预占承接走；
 *     · biz_no 仍是本单号     → readBudgetCoverage / confirmInTx / releaseInTx 都能认出它，
 *                               冲正后重新核销不必再走一遍正式提交就能覆盖本次费用。
 *
 * 多轮「确认 → 冲正 → 再确认 → 再冲正」为什么不会重复计数：
 *   回冲额只从「occ_kind='NORMAL' 的原始预占行」与「CONFIRMED 的承接分配」归集，
 *   这两类行在首轮确认后就不再变化；红字行被显式排除。
 *   另加一道 liveReverse 闸门：上一轮红字预占还没被重新确认时，拒绝二次回冲。
 *
 * 已知取舍：
 *   冲正不会复活原备用金事项的可分配池——原承接分配是 CONFIRMED 终态，不做逆向迁移；
 *   红字预占 matter_no 为 NULL，因此也不会被同事项的其他单据承接。
 *   红字预占只代表「本单的预算覆盖已恢复」，代表不了「原事项的额度已恢复」。
 *   若冲正后不重新核销而要整单作废，releaseInTx 会拒绝执行（BUDGET_REVERSE_NEEDS_RECON）
 *   并要求先走对账：因为红字金额里含承接部分，直接全额释放会放大预算可用额度。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} p
 * @param {string} p.bizType
 * @param {string} p.bizNo
 * @param {number} [p.expenseCents] 被冲正核销单的费用全额 E；传入即做交叉校验
 * @param {string} [p.reason]
 * @param {number|null} [p.operatorEmpId]
 * @param {string} [p.operatorAccount]
 * @param {string} [p.idemKey]
 * @returns {{reversed:boolean, returnedCents:number, inheritedCents:number,
 *            ownUsedCents:number, occNo:string|null, reverseOccNos:string[],
 *            assignNos:string[], budgets:Array<object>, budgetCode:string|null,
 *            reason?:string}}
 */
export function reverseConfirmInTx(db, p) {
  const at = nowIso();

  // 闸门：上一轮红字预占还活着，说明本单处于「已冲正、尚未重新核销」状态。
  // 此时再回冲一次等于把同一笔费用退两遍，而预算超发是不可逆的错账，必须直接拒绝。
  const liveReverse = row(db.prepare(
    `SELECT occ_no, amount_cents FROM bud_occupation
      WHERE biz_type = ? AND biz_no = ? AND occ_kind = 'REVERSE'
        AND occ_status IN ('OCCUPIED','PART_USED')
      ORDER BY occ_id DESC LIMIT 1`).get(p.bizType, p.bizNo));
  if (liveReverse) {
    throw new StateError(
      `单据 ${p.bizNo} 已存在尚未被重新核销的红字预占 ${liveReverse.occNo}` +
      `（${formatCentsDisplay(liveReverse.amountCents)}），本次回冲被拒绝；` +
      `重复回冲会让预算可用额度凭空增加`,
      { bizNo: p.bizNo, occNo: liveReverse.occNo, amountCents: liveReverse.amountCents },
      'BUDGET_ALREADY_REVERSED');
  }

  // (1) 承接部分：本单已 CONFIRMED 的承接分配，按「原预占所属预算」归集。
  const assigns = rows(db.prepare(
    `SELECT a.assign_no, a.src_occ_no, a.amount_cents, o.budget_id AS src_budget_id
       FROM bud_occ_assignment a JOIN bud_occupation o ON o.occ_no = a.src_occ_no
      WHERE a.dst_biz_type = ? AND a.dst_biz_no = ? AND a.assign_status = 'CONFIRMED'`)
    .all(p.bizType, p.bizNo));
  const inheritedCents = assigns.reduce((s, a) => s + a.amountCents, 0);

  // (2) 本单新增部分：只认 occ_kind='NORMAL' 的原始预占行。
  //     occupyInTx 插入时 used_cents = 0，此后只有 confirmInTx 会增加它，
  //     因此 NORMAL 行的 used_cents 之和就是确认时记入「已使用」的本单新增额。
  //     releaseInTx 只动 released_cents，不影响这里的口径。
  const ownGroups = rows(db.prepare(
    `SELECT budget_id, SUM(used_cents) AS used_cents
       FROM bud_occupation
      WHERE biz_type = ? AND biz_no = ? AND occ_kind = 'NORMAL'
      GROUP BY budget_id`).all(p.bizType, p.bizNo));
  const ownUsedCents = ownGroups.reduce((s, g) => s + g.usedCents, 0);

  const returnedCents = inheritedCents + ownUsedCents;

  // (3) 与调用方声明的费用全额交叉校验。
  //     F13 的核销确认有「预算覆盖 ≥ 本次费用」的前置闸门，因此正常情况下必然相等；
  //     不相等说明台账已经漂了。此时宁可拒绝冲正并要求对账，也不写一个猜出来的金额
  //     ——猜错的方向如果是「多退」，就会造成预算超发。
  if (p.expenseCents !== undefined && p.expenseCents !== null) {
    const E = Number(p.expenseCents);
    if (!Number.isSafeInteger(E) || E < 0) {
      throw new AppError(`回冲金额 expenseCents 非法：${p.expenseCents}（要求非负整数「分」）`,
        'AMOUNT_FORMAT', { httpStatus: 400, detail: { received: p.expenseCents } });
    }
    if (E !== returnedCents) {
      throw new StateError(
        `单据 ${p.bizNo} 的预算台账与核销金额不一致：核销费用 ${formatCentsDisplay(E)}，` +
        `但已确认的预算占用只有 ${formatCentsDisplay(returnedCents)}` +
        `（承接 ${formatCentsDisplay(inheritedCents)} + 本单 ${formatCentsDisplay(ownUsedCents)}）；` +
        `本次不冲正，请先进入对账`,
        { bizNo: p.bizNo, expenseCents: E, returnedCents, inheritedCents, ownUsedCents },
        'BUDGET_REVERSE_MISMATCH');
    }
  }

  // (4) 按预算归集回冲金额。跨部门/跨科目承接时「原预占所属预算」与「本单预占所属预算」
  //     可能不是同一个，必须分组处理；否则会出现「A 预算多扣、B 预算少扣」的错账。
  const perBudget = new Map();
  const add = (budgetId, cents) => {
    if (cents > 0) perBudget.set(budgetId, (perBudget.get(budgetId) ?? 0) + cents);
  };
  for (const a of assigns) add(a.srcBudgetId, a.amountCents);
  for (const g of ownGroups) add(g.budgetId, g.usedCents);

  if (perBudget.size === 0) {
    return { reversed: false, returnedCents: 0, inheritedCents: 0, ownUsedCents: 0,
      occNo: null, reverseOccNos: [], assignNos: [], budgets: [], budgetCode: null,
      reason: '本单没有已确认的预算占用，无需回冲' };
  }

  const budgets = [];
  const reverseOccNos = [];
  for (const [budgetId, cents] of perBudget) {
    const b = row(db.prepare(
      'SELECT budget_id, budget_code, used_cents, total_cents, version FROM bud_budget WHERE budget_id = ?')
      .get(budgetId));
    if (!b) throw new StateError(`预算主键 ${budgetId} 不存在，无法回冲已使用预算`, { budgetId });
    const newUsed = b.usedCents - cents;
    if (newUsed < 0) {
      // CHECK (used_cents >= 0) 也会拦，这里给出人能看懂的原因，并且明确不写库
      throw new StateError(
        `预算 ${b.budgetCode} 已使用 ${formatCentsDisplay(b.usedCents)} 小于本次要回冲的 ` +
        `${formatCentsDisplay(cents)}，账目已不一致，须先进入对账再冲正`,
        { budgetCode: b.budgetCode, usedCents: b.usedCents, returnedCents: cents },
        'BUDGET_REVERSE_OVERSHOT');
    }
    conditionalUpdate(db,
      `UPDATE bud_budget SET used_cents = ?, version = version + 1, updated_at = ?
        WHERE budget_id = ? AND version = ?`,
      [newUsed, at, b.budgetId, b.version], { what: `预算 ${b.budgetCode}` });

    // 红字预占：把同一笔金额加回「有效预占」，可用额度才不会凭空变大。
    const revOccNo = nextBizNo(db, { table: 'bud_occupation', column: 'occ_no', prefix: 'OCC-R', pad: 3 });
    db.prepare(`INSERT INTO bud_occupation
        (occ_no, budget_id, matter_no, biz_type, biz_no, biz_version, amount_cents,
         used_cents, released_cents, occ_status, occ_kind, source_note, idem_key,
         created_at, updated_at, version)
        VALUES (?,?,NULL,?,?,?,?,0,0,'OCCUPIED','REVERSE',?,?,?,?,0)`)
      .run(revOccNo, b.budgetId, p.bizType, p.bizNo, 1, cents,
        `红字预占：单据 ${p.bizNo} 核销冲正，回冲已使用预算 ${formatCentsDisplay(cents)}，` +
        `恢复本单预算覆盖（原预占与承接分配保持 CONFIRMED 留档）`,
        p.idemKey ? `${p.idemKey}:RV:${b.budgetId}` : null, at, at);

    reverseOccNos.push(revOccNo);
    budgets.push({ budgetId: b.budgetId, budgetCode: b.budgetCode,
      returnedCents: cents, returned: formatCents(cents), usedAfterCents: newUsed,
      reverseOccNo: revOccNo });
  }

  writeOpLog(db, {
    bizType: 'BUD_OCC', bizNo: reverseOccNos[0] ?? p.bizNo, action: 'BUDGET_REVERSE',
    operatorEmpId: p.operatorEmpId ?? null, operatorAccount: p.operatorAccount ?? null,
    beforeStatus: null, afterStatus: 'OCCUPIED',
    objVersion: 0, amountCents: returnedCents, idemKey: p.idemKey ?? null, result: 'SUCCESS',
    reason: (p.reason ? `${p.reason}；` : '') +
      `红字回冲已使用预算 ${returnedCents} 分（承接 ${inheritedCents} + 本单 ${ownUsedCents}），` +
      `涉及 ${budgets.map((b) => `${b.budgetCode} ${b.returnedCents} 分`).join('、')}；` +
      `补记红字预占 ${reverseOccNos.join('、')}（OCCUPIED，matter_no 为空），` +
      `使「当前可用」回到确认前水平；原预占行与承接分配行保持 CONFIRMED 留档，不做逆向状态迁移`, at,
  });

  return { reversed: true, returnedCents, inheritedCents, ownUsedCents,
    occNo: reverseOccNos[0] ?? null, reverseOccNos,
    assignNos: assigns.map((a) => a.assignNo),
    budgets, budgetCode: budgets[0]?.budgetCode ?? null };
}

/** 已使用预算 += n，并把预算行版本 +1（条件更新，冲突即整笔回滚）。 */
function bumpBudgetUsed(db, budgetId, cents, at) {
  const b = row(db.prepare('SELECT budget_code, used_cents, total_cents, version FROM bud_budget WHERE budget_id = ?')
    .get(budgetId));
  if (!b) throw new StateError(`预算主键 ${budgetId} 不存在`, { budgetId });
  const newUsed = b.usedCents + cents;
  if (newUsed > b.totalCents) {
    // CHECK (used_cents <= total_cents) 也会拦，但这里给出人能看懂的原因
    throw new StateError(
      `预算 ${b.budgetCode} 已使用将从 ${formatCentsDisplay(b.usedCents)} 增加到 ` +
      `${formatCentsDisplay(newUsed)}，超过预算总额 ${formatCentsDisplay(b.totalCents)}；` +
      `本次不产生超支记账`,
      { budgetCode: b.budgetCode, totalCents: b.totalCents, usedCents: b.usedCents, addCents: cents });
  }
  conditionalUpdate(db,
    `UPDATE bud_budget SET used_cents = ?, version = version + 1, updated_at = ?
      WHERE budget_id = ? AND version = ?`,
    [newUsed, at, budgetId, b.version], { what: `预算 ${b.budgetCode}` });
}

// 四、对外独立写接口（自带事务与幂等）——供 A/B 直接调用

/**
 * 正式建立预算预占（OCCUPY）。
 * A/B 的费用单「正式提交成功」后调用；C 的备用金申领提交也走这里。
 *
 * @param {object} p
 * @param {string} p.loginEmpNo  实际操作账号（X-Emp-No）
 * @param {string} p.idemKey     幂等键，必填
 * @param {number} p.budgetId
 * @param {string|null} p.matterNo
 * @param {string} p.bizType
 * @param {string} p.bizNo
 * @param {number} p.expenseCents
 */
export function occupy(p) {
  const operator = guarded(() => resolveOperator(p.loginEmpNo), '身份解析');
  enforcePolicy({ operator, operationKind: 'OCCUPY', action: '建立预算预占' });
  if (!p.idemKey) throw new AppError('建立预算预占必须携带幂等键 idemKey', 'IDEM_KEY_REQUIRED', { httpStatus: 400 });
  const { result, replayed, resultCode } = writeTx((db) => idempotent(db,
    { key: p.idemKey, scope: 'BUD_OCCUPY', payload: { budgetId: p.budgetId, bizType: p.bizType, bizNo: p.bizNo, expenseCents: p.expenseCents } },
    () => {
      const r = occupyInTx(db, { ...p, operatorEmpId: operator.empId, operatorAccount: operator.empNo });
      return {
        occNo: r.occNo, assignNos: r.assignNos, plan: r.plan,
        inheritCents: r.inheritCents, inherit: formatCents(r.inheritCents),
        newDemandCents: r.newDemandCents, newDemand: formatCents(r.newDemandCents),
        availableBeforeCents: r.availableBeforeCents, availableBefore: formatCents(r.availableBeforeCents),
        availableAfterCents: r.availableAfterCents, availableAfter: formatCents(r.availableAfterCents),
        budgetCode: r.budget.budgetCode, budgetVersion: r.budget.budgetVersion + 1,
        semantics: OP_SEMANTICS.OCCUPY, at: nowIso(),
      };
    }), { name: 'sp_bud_occupy' });
  // 三个对外写接口都补上 verdict：页面与 D 的智能体不该为了显示一句人话
  // 而去认识每个接口各自的 data 结构（信封里 verdictCode 为 null 时，
  // 前端只能显示「操作成功」这种没有信息量的文案）。
  return { ok: true, replayed, resultCode, data: result,
    verdict: pass(replayed
      ? `幂等重放：单据 ${p.bizNo} 的预算预占已于首次请求建立，未重复占用额度`
      : (result.occNo
        ? `预算 ${result.budgetCode} 已为 ${p.bizNo} 新建预占 ${result.occNo}，` +
          `承接既有额度 ${formatCentsDisplay(result.inheritCents)}、新增占用 ${formatCentsDisplay(result.newDemandCents)}，` +
          `可用余额由 ${formatCentsDisplay(result.availableBeforeCents)} 变为 ${formatCentsDisplay(result.availableAfterCents)}`
        : `预算 ${result.budgetCode} 现有预占足以覆盖 ${p.bizNo} 的费用 ${formatCentsDisplay(p.expenseCents)}，` +
          `全部由承接分配解决（${result.assignNos.join('、') || '无'}），未新建预占、可用余额不变`),
      { budgetCode: result.budgetCode, occNo: result.occNo, replayed }) };
}

/** 释放预算预占（OCCUPY 的反向动作，可重复调用不产生副作用）。 */
export function release(p) {
  const operator = guarded(() => resolveOperator(p.loginEmpNo), '身份解析');
  enforcePolicy({ operator, operationKind: 'RELEASE', action: '释放预算预占' });
  if (!p.idemKey) throw new AppError('释放预算预占必须携带幂等键 idemKey', 'IDEM_KEY_REQUIRED', { httpStatus: 400 });
  const { result, replayed, resultCode } = writeTx((db) => idempotent(db,
    { key: p.idemKey, scope: 'BUD_RELEASE', payload: { bizType: p.bizType, bizNo: p.bizNo, reason: p.reason ?? null } },
    () => {
      const r = releaseInTx(db, { ...p, operatorEmpId: operator.empId, operatorAccount: operator.empNo });
      return { ...r, releaseCents: r.releaseCents, release: formatCents(r.releaseCents),
        returnCents: r.returnCents, semantics: OP_SEMANTICS.OCCUPY, at: nowIso() };
    }), { name: 'sp_bud_release' });
  return { ok: true, replayed, resultCode, data: result,
    verdict: pass(replayed
      ? `幂等重放：${p.bizNo} 的预算预占释放已于首次请求完成，重复调用不产生副作用`
      : (result.releaseCents > 0
        ? `${p.bizNo} 的预算预占已释放 ${formatCentsDisplay(result.releaseCents)}` +
          (result.returnCents > 0
            ? `，其中 ${formatCentsDisplay(result.returnCents)} 按承接来源归还原预占池（第九章：释放要还回被承接的那一方）`
            : '，无承接来源需要归还')
        // release 可重复调用且不得有副作用，所以「没有可释放的预占」是正常结果，
        // 必须和「释放了 0 元」区分开——后者会让人以为额度被谁动过。
        : `${p.bizNo} 当前没有处于有效状态的预算预占，本次无额度需要释放；预算可用余额不变`),
      { releaseCents: result.releaseCents, returnCents: result.returnCents, replayed }) };
}

/**
 * 回冲「预占转已使用」（CONFIRM 的反向动作，红字冲销）。
 * 正常由 F13 的核销冲正在同一事务内直接调 reverseConfirmInTx；
 * 这里提供独立入口，供 A/B 的费用单整单作废时单独回冲预算。
 */
export function reverseConfirm(p) {
  const operator = guarded(() => resolveOperator(p.loginEmpNo), '身份解析');
  // 回冲已使用预算属于受控处理动作：它会改变全公司可见的可用额度，
  // 不能由普通报销人自行发起。复用 WO_CONFIRM 的权限口径（财务处理权限）。
  enforcePolicy({ operator, operationKind: 'WO_CONFIRM', action: '预算已使用回冲' });
  if (!p.idemKey) throw new AppError('预算回冲必须携带幂等键 idemKey', 'IDEM_KEY_REQUIRED', { httpStatus: 400 });
  const { result, replayed, resultCode } = writeTx((db) => idempotent(db,
    { key: p.idemKey, scope: 'BUD_REVERSE_CONFIRM', payload: { bizType: p.bizType, bizNo: p.bizNo, reason: p.reason ?? null } },
    () => {
      const r = reverseConfirmInTx(db, { ...p, operatorEmpId: operator.empId, operatorAccount: operator.empNo });
      return { ...r, returnedCents: r.returnedCents, returned: formatCents(r.returnedCents),
        semantics: OP_SEMANTICS.CONFIRM, at: nowIso() };
    }), { name: 'sp_bud_reverse_confirm' });
  return { ok: true, replayed, resultCode, data: result,
    verdict: pass(replayed
      ? `幂等重放：${p.bizNo} 的预算已使用回冲已于首次请求完成，未重复回冲`
      : (result.reversed
        ? `${p.bizNo} 的「预占转已使用」已红字回冲 ${formatCentsDisplay(result.returnedCents)}：` +
          `已使用额度减回，并补记 occ_kind=REVERSE 的预占行把有效预占加回，` +
          `两侧等额、预算总额不变（第十章：红字冲销不改历史，只追加反向记录）`
        // reversed=false 是「本来就没有已确认的占用」，不是失败也不是回冲了 0 元；
        // 说成「回冲 0.00 元」会让操作人以为账被动过了。
        : `${p.bizNo} 没有处于已确认状态的预算占用，本次无需回冲；预算台账未发生任何变化`),
      { reversed: result.reversed, returnedCents: result.returnedCents, replayed }) };
}

// 五、内部工具

/**
 * 在（只读或写）事务中重读预算 + 本事项预占 + 承接分配，算出可承接池。
 * forecast() 与 occupyInTx() 共用同一段读取逻辑，保证「算的」和「写的」口径一致。
 */
function readPlanSnapshot(db, p) {
  const expenseCents = Number(p.expenseCents);
  if (!Number.isSafeInteger(expenseCents) || expenseCents < 0) {
    return { error: missingInfo(`本次待覆盖费用 expenseCents 非法：${p.expenseCents}（要求非负整数「分」）`) };
  }
  if (!p.bizNo || !p.bizType) {
    return { error: missingInfo('缺少 bizType / bizNo，无法确定预占归属的单据') };
  }

  let budgetId = p.budgetId ?? null;
  if (!budgetId && p.matterNo) {
    const m = row(db.prepare('SELECT budget_id FROM adv_matter WHERE matter_no = ?').get(p.matterNo));
    if (!m) return { error: notSatisfied(`业务事项 ${p.matterNo} 不存在`, { matterNo: p.matterNo }) };
    budgetId = m.budgetId;
  }
  if (!budgetId) {
    return { error: missingInfo('未指定预算（budgetId），且事项未关联预算；预算不能由系统猜测') };
  }
  const budget = row(db.prepare(`SELECT ${BUDGET_COLUMNS} FROM v_bud_available WHERE budget_id = ?`).get(budgetId));
  if (!budget) return { error: notSatisfied(`预算主键 ${budgetId} 不存在`, { budgetId }) };

  // 本事项下的既有预占（承接只能同事项，第九章/第十章）。
  // 注意：只有「费用单」（DAILY / TRAVEL）才承接既有预占。
  // 备用金申领（ADVANCE）本身就是预占的来源，若允许它再承接同事项旧预占，
  // 同一笔钱会被两张申领单同时占用，因此这里直接给出空池。
  const canInherit = p.bizType === 'DAILY' || p.bizType === 'TRAVEL';
  const occupations = (canInherit && p.matterNo)
    ? rows(db.prepare(
        `SELECT occ_no, amount_cents, used_cents, released_cents, occ_status
           FROM bud_occupation WHERE matter_no = ? ORDER BY occ_no`).all(p.matterNo))
    : [];
  const occNos = occupations.map((o) => o.occNo);
  const existingAssignments = occNos.length
    ? rows(db.prepare(
        `SELECT src_occ_no, dst_biz_type, dst_biz_no, amount_cents, assign_status
           FROM bud_occ_assignment WHERE src_occ_no IN (${occNos.map(() => '?').join(',')})`)
        .all(...occNos))
    : [];
  const pool = assignablePool(occupations, existingAssignments, p.bizNo);
  return { budget, expenseCents, pool, occupations, existingAssignments, canInherit };
}

/** 元 → 分的筛选换算统一走 common.yuanToCentsFilter（三个台账共用一份）。 */

function echoBudgetFilters(f) {
  const active = [];
  const push = (label, v) => { if (v !== undefined && v !== null && String(v).trim() !== '') active.push({ label, value: String(v).trim() }); };
  push('预算（编号或名称）', f.budgetKeyword);
  push('部门', f.deptCode);
  push('预算科目', f.subjectCode);
  push('预算年度', f.fiscalYear);
  push('预算状态', f.budgetStatus);
  push('可用下限（元）', f.availableMin);
  push('可用上限（元）', f.availableMax);
  return { conditionCount: active.length, conditions: active, meetsCourseRule: active.length >= 3 };
}

/** 数据库不可用 → UNDETERMINED：预算查不到绝不等于「预算充足」或「预算不足」。 */
function undeterminedBudget(e, what) {
  if (e && e.code === 'DB_UNAVAILABLE') {
    return { ok: false, data: null,
      verdict: undetermined(
        `${what}暂时无法判断：${e.message}。数据库不可用既不能判定为预算充足，` +
        `也不能判定为预算不足，本项检查标记为「检查未完成」`, { code: e.code, what }) };
  }
  throw e;
}
