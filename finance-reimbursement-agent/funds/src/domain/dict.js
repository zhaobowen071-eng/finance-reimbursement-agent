// dict.js · 状态字典与合法迁移表（模块C）
// 责任人 C   版本 V1.0   日期 2026-10-18
// 依据《完整业务逻辑》第十八章：
//   「业务申请、审核问题和执行台账分别保存状态。前端显示组合进度，
//     后台通过允许的迁移控制每次操作。」
//   「权限在动作发生时判断……每个动作记录实际操作账号、时间、对象版本、
//     前后状态和原因。」
// 两张表分别落地：
//   · 枚举中文名   → 数据库表 sys_dict（种子数据），前端下拉与提示直接读库，
//                    避免前后端各写一份中文；
//   · 合法迁移     → 本文件（数据库没有 CHECK 能表达「从 A 只能到 B」，
//                    迁移合法性属于业务规则，放在服务层集中判断）。
//   两者必须一致：sys_dict 的 dict_type 名称与下方 *_STATUS 常量逐字对应，
//   由 src/test-unit/dict.test.js 做一致性断言。
// 另一个必须分清的口径（第十章交接约定）：
//   每个对外接口都要声明自己是 QUERY / PREVIEW / OCCUPY / CONFIRM 中的哪一种，
//   预审页面只能 QUERY 或 PREVIEW，绝不能改变资金状态。

import { StateError } from '../domain/errors.js';

/** 接口语义等级。PREVIEW 与 QUERY 都不得写资金表。 */
export const OP_SEMANTICS = Object.freeze({
  /** 只读查询，返回数据时点与记录版本。 */
  QUERY: 'QUERY',
  /** 测算：算给人看，不落任何资金占用。 */
  PREVIEW: 'PREVIEW',
  /** 建立占用（备用金冲抵占用 H、预算预占、还款冻结 F）。可释放。 */
  OCCUPY: 'OCCUPY',
  /** 正式确认，产生台账事实（核销 W、已确认还款 R、实际发放 P）。须冲正而非删除。 */
  CONFIRM: 'CONFIRM',
});

/**
 * 四类接口语义的对外说明，由 GET /api/meta/state-machines 原样导出。
 *
 * 调用方根据这些字段决定请求能否重试，以及失败后释放占用还是冲正。
 */
export const OP_SEMANTICS_DESC = Object.freeze({
  QUERY: Object.freeze({
    label: '只读查询', writesData: false, retrySafe: true, needsIdemKey: false,
    undoBy: '无需回退',
    desc: '只读，返回数据时点 readAt 与记录版本 version；不产生任何占用或台账事实。',
  }),
  PREVIEW: Object.freeze({
    label: '测算（不落库）', writesData: false, retrySafe: true, needsIdemKey: false,
    undoBy: '无需回退',
    desc: '把结论算给人看，不写任何表。正式提交时会在写事务内重读重算，' +
          '因此测算结果不构成承诺，只用于界面提示与决策取证。',
  }),
  OCCUPY: Object.freeze({
    label: '建立占用（可释放）', writesData: true, retrySafe: false, needsIdemKey: true,
    undoBy: '调用成对的释放接口（release / releaseOffset）',
    desc: '建立冲抵占用 H、预算预占或还款冻结 F：额度被锁定但尚未成为台账事实。' +
          '单据退回、撤回、驳回、作废时必须成对释放，否则额度被永久锁死。',
  }),
  CONFIRM: Object.freeze({
    label: '正式确认（须冲正）', writesData: true, retrySafe: false, needsIdemKey: true,
    undoBy: '只能冲正（reverse），不得物理删除',
    desc: '产生台账事实：实际发放 P、已核销 W、已确认还款 R、预算转已使用。' +
          '受控动作默认仅财务部在职人员可执行；事后更正一律走冲正并保留原因。',
  }),
});

// 一、备用金申领单 adv_application.app_status
export const ADV_APP_STATUS = Object.freeze({
  DRAFT: 'DRAFT',
  SUBMITTED: 'SUBMITTED',
  RETURNED: 'RETURNED',
  WITHDRAWN: 'WITHDRAWN',
  REJECTED: 'REJECTED',
  APPROVED: 'APPROVED',
  PART_DISBURSED: 'PART_DISBURSED',
  DISBURSED: 'DISBURSED',
  CANCELLED: 'CANCELLED',
});

/** 申领单合法迁移：from → Set(to)。 */
const ADV_APP_TRANSITIONS = {
  DRAFT: ['SUBMITTED', 'CANCELLED'],
  SUBMITTED: ['APPROVED', 'REJECTED', 'RETURNED', 'WITHDRAWN', 'CANCELLED'],
  RETURNED: ['SUBMITTED', 'WITHDRAWN', 'CANCELLED'],
  WITHDRAWN: ['DRAFT'],       // 按制度复制为草稿重新办理，不改写历史
  REJECTED: ['DRAFT'],
  APPROVED: ['PART_DISBURSED', 'DISBURSED'],
  PART_DISBURSED: ['PART_DISBURSED', 'DISBURSED'],  // 允许多次部分发放
  DISBURSED: [],
  CANCELLED: [],
};

// 二、报销单 biz_reimburse.rb_status（A/B 主责，C 提供联调桩）
const RB_TRANSITIONS = {
  DRAFT: ['PRE_AUDIT', 'SUBMITTED'],
  PRE_AUDIT: ['DRAFT', 'SUBMITTED'],   // 预审只读，允许回到草稿继续改
  SUBMITTED: ['APPROVED', 'REJECTED', 'RETURNED', 'WITHDRAWN'],
  RETURNED: ['PRE_AUDIT', 'SUBMITTED', 'WITHDRAWN'],
  WITHDRAWN: ['DRAFT'],
  REJECTED: ['DRAFT'],
  APPROVED: ['PART_EXECUTED', 'EXECUTED'],
  PART_EXECUTED: ['PART_EXECUTED', 'EXECUTED'],
  EXECUTED: [],
};

// 三、资金台账状态（已生效记录只能冲正，不能物理删除）
/** 核销单 adv_writeoff.wo_status */
const WO_TRANSITIONS = { EFFECTIVE: ['REVERSED'], REVERSED: [] };

/** 补付执行结果 adv_writeoff.payment_status —— 批准 ≠ 已付款（第十五章） */
const PAYMENT_TRANSITIONS = {
  UNPAID: ['PART_PAID', 'PAID', 'PAY_FAILED'],
  PART_PAID: ['PAID', 'PAY_FAILED'],
  PAY_FAILED: ['UNPAID', 'PART_PAID', 'PAID'],   // 失败可重试，重试不重复记账
  PAID: [],
};

/** 还款 adv_repayment.rep_status */
const REP_TRANSITIONS = {
  PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['REVERSED'],       // 已确认到账只能冲正，不能改成取消
  CANCELLED: [],
  REVERSED: [],
};

/** 冲抵占用 adv_offset_occupation.occ_status */
const ADV_OCC_TRANSITIONS = {
  OCCUPIED: ['CONFIRMED', 'RELEASED'],
  CONFIRMED: [],
  RELEASED: [],
};

/** 预算预占 bud_occupation.occ_status */
const BUD_OCC_TRANSITIONS = {
  OCCUPIED: ['PART_USED', 'CONFIRMED', 'RELEASED'],
  PART_USED: ['PART_USED', 'CONFIRMED', 'RELEASED'],
  CONFIRMED: [],
  RELEASED: [],
};

/** 预占承接分配 bud_occ_assignment.assign_status */
const ASSIGN_TRANSITIONS = {
  ACTIVE: ['CONFIRMED', 'RETURNED'],
  CONFIRMED: [],
  RETURNED: [],
};

/** 发放 adv_disbursement.disb_status */
const DISB_TRANSITIONS = { DISBURSED: ['REVERSED'], REVERSED: [] };

/** 事项 adv_matter.matter_status */
const MATTER_TRANSITIONS = {
  OPEN: ['SETTLED', 'CLOSED'],
  SETTLED: ['OPEN'],      // 结清后发现新费用或对账事项，受控回到未结清
  CLOSED: [],
};

/** 对账 adv_reconciliation.recon_status */
const RECON_TRANSITIONS = {
  OPEN: ['PROCESSING', 'RESOLVED', 'CANCELLED'],
  PROCESSING: ['RESOLVED', 'CANCELLED'],
  RESOLVED: [],
  CANCELLED: [],
};

/** 授权 sys_delegation.deleg_status（A 主责，C 复用其校验口径） */
const DELEG_TRANSITIONS = {
  ACTIVE: ['REVOKED', 'EXPIRED'],
  REVOKED: [],
  EXPIRED: [],
};

/** 状态机注册表：dictType → 迁移表。dictType 与 sys_dict.dict_type 同名。 */
export const STATE_MACHINES = Object.freeze({
  ADV_APP_STATUS: Object.freeze(ADV_APP_TRANSITIONS),
  RB_STATUS: Object.freeze(RB_TRANSITIONS),
  WO_STATUS: Object.freeze(WO_TRANSITIONS),
  PAYMENT_STATUS: Object.freeze(PAYMENT_TRANSITIONS),
  REP_STATUS: Object.freeze(REP_TRANSITIONS),
  ADV_OCC_STATUS: Object.freeze(ADV_OCC_TRANSITIONS),
  BUD_OCC_STATUS: Object.freeze(BUD_OCC_TRANSITIONS),
  ASSIGN_STATUS: Object.freeze(ASSIGN_TRANSITIONS),
  DISB_STATUS: Object.freeze(DISB_TRANSITIONS),
  MATTER_STATUS: Object.freeze(MATTER_TRANSITIONS),
  RECON_STATUS: Object.freeze(RECON_TRANSITIONS),
  DELEG_STATUS: Object.freeze(DELEG_TRANSITIONS),
});

/** 状态机业务异常（定义见 domain/errors.js，此处仅转出口供调用方 import）。 */
export { StateError };

/**
 * 判断一次状态迁移是否合法。
 * @param {keyof typeof STATE_MACHINES} dictType
 * @param {string} from
 * @param {string} to
 * @returns {boolean}
 */
export function canTransition(dictType, from, to) {
  const sm = STATE_MACHINES[dictType];
  if (!sm) throw new Error(`未注册的状态机：${dictType}`);
  const allowed = sm[from];
  if (!allowed) return false;              // from 不在字典中，一律不合法
  return allowed.includes(to);
}

/**
 * 断言迁移合法，否则抛 StateError。
 * 错误文案要能直接给报销人看，所以带上「当前状态 → 目标状态」与允许列表。
 */
export function assertTransition(dictType, from, to, bizNo = '') {
  if (canTransition(dictType, from, to)) return;
  const sm = STATE_MACHINES[dictType];
  const allowed = sm[from];
  throw new StateError(
    `${bizNo ? bizNo + '：' : ''}状态不允许该操作（${dictType} ${from} → ${to}）。` +
    (allowed
      ? `当前状态只允许迁移到：${allowed.length ? allowed.join(' / ') : '（终态，不可再迁移）'}`
      : `未知状态值 ${from}`),
    { dictType, from, to, allowed: allowed ?? null }
  );
}

/** 列出某状态可达的下一状态，供页面按钮可用性判断（后台仍会再校验一次）。 */
export function nextStates(dictType, from) {
  const sm = STATE_MACHINES[dictType];
  if (!sm) throw new Error(`未注册的状态机：${dictType}`);
  return [...(sm[from] ?? [])];
}

/** 是否终态（终态不允许普通编辑与撤回，更正须走受控记录）。 */
export function isTerminal(dictType, status) {
  return nextStates(dictType, status).length === 0;
}

/**
 * 结清判断口径（第十八章）：
 *   实际已发金额 − 实际已核销金额 − 确认已还金额 = 0，
 *   且无尚未处理的占用、还款冻结或对账事项时，才能标为结清。
 *   报销单已经审批、费用刚好等于借款，均不能单独证明备用金已结清。
 * 该函数只做纯计算，写库由 service/repayment.js 在事务中执行。
 *
 * @param {{unsettledCents:number, offsetOccCents:number, repayFreezeCents:number, openReconCnt:number}} b
 * @returns {{canSettle:boolean, verdict:string, reason:string, blockers:string[]}}
 */
export function evaluateSettlement(b) {
  const blockers = [];
  if (b.unsettledCents !== 0) blockers.push(`未结清余额 ${b.unsettledCents} 分（P−W−R ≠ 0）`);
  if (b.offsetOccCents !== 0) blockers.push(`存在在途冲抵占用 ${b.offsetOccCents} 分`);
  if (b.repayFreezeCents !== 0) blockers.push(`存在待确认还款冻结 ${b.repayFreezeCents} 分`);
  if (b.openReconCnt !== 0) blockers.push(`存在 ${b.openReconCnt} 条未处理对账事项`);
  return {
    canSettle: blockers.length === 0,
    verdict: blockers.length === 0 ? 'CAN_SETTLE' : 'NOT_SETTLED',
    reason: blockers.length === 0
      ? 'P−W−R=0 且无在途占用、还款冻结与未处理对账事项'
      : blockers.join('；'),
    blockers,
  };
}
