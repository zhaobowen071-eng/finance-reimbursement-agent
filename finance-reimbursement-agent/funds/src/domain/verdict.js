// verdict.js · 统一判断结果口径
// 责任人 C   版本 V1.0   日期 2026-10-18
// 依据《四人小组详细任务安排》第二章「统一业务口径」：
//   判断结果分别表示 通过 / 缺信息 / 需复核 / 明确不满足 / 暂时无法判断，
//   不能把缺件直接等同最终驳回。
// 依据《完整业务逻辑》第十四章「比对过程中的统一返回」：
//   匹配到、未匹配到、存在多候选、数据不可用和检查未完成应分别表达；
//   数据库超时不等于无备用金，未检索到制度不等于不限额，
//   未返回重复记录也不等于查重成功。
// 因此 C 模块对外返回的每个结论都带一个 verdict 码，并且必须同时给出：
//   · message  给人看的一句话（含金额与依据，不只给码）
//   · evidence 依据来源（读了哪张表/视图、记录版本、读取时点）
// 禁止的做法：查询失败时返回 PASS，或返回「余额为 0」冒充「无备用金」。

/** 五种判断结果码。 */
export const VERDICT = Object.freeze({
  /** 通过：条件明确满足，可继续下一步。 */
  PASS: 'PASS',
  /** 缺信息：入参或数据缺项，需要补交后重查，不等于驳回。 */
  MISSING_INFO: 'MISSING_INFO',
  /** 需复核：存在多候选或歧义，须人工确认，不得自动择一。 */
  NEED_REVIEW: 'NEED_REVIEW',
  /** 明确不满足：依据充分且确定不通过（如预算缺口、余额不足）。 */
  NOT_SATISFIED: 'NOT_SATISFIED',
  /** 暂时无法判断：数据不可用（库超时、依赖服务未返回），不得当作通过或违规。 */
  UNDETERMINED: 'UNDETERMINED',
});

/** 判断码 → 中文名，与 sys_dict 的 VERDICT 字典一致。 */
export const VERDICT_NAME = Object.freeze({
  PASS: '通过',
  MISSING_INFO: '缺信息',
  NEED_REVIEW: '需复核',
  NOT_SATISFIED: '明确不满足',
  UNDETERMINED: '暂时无法判断',
});

/**
 * 判断码是否阻断后续处理。
 * 只有 NOT_SATISFIED 是「确定的不通过」；
 * MISSING_INFO / NEED_REVIEW / UNDETERMINED 都要求停下来补交或复核，
 * 但语义不同，页面提示也不同，不能混为一谈。
 */
export const VERDICT_BLOCKING = Object.freeze({
  PASS: false,
  MISSING_INFO: true,
  NEED_REVIEW: true,
  NOT_SATISFIED: true,
  UNDETERMINED: true,
});

/**
 * 构造一个判断结果对象。
 * @param {keyof typeof VERDICT} code
 * @param {string} message 面向报销人的一句话，含金额与依据
 * @param {object} [evidence] 依据来源：表/视图名、记录版本、读取时点、条款等
 * @returns {{verdict:string, verdictName:string, blocking:boolean, message:string, evidence:object}}
 */
export function verdict(code, message, evidence = {}) {
  if (!Object.prototype.hasOwnProperty.call(VERDICT_NAME, code)) {
    throw new Error(`未知判断码 ${code}；只允许 ${Object.keys(VERDICT).join('/')}`);
  }
  return Object.freeze({
    verdict: code,
    verdictName: VERDICT_NAME[code],
    blocking: VERDICT_BLOCKING[code],
    message,
    evidence: Object.freeze({ ...evidence }),
  });
}

export const pass = (message, evidence) => verdict(VERDICT.PASS, message, evidence);
export const missingInfo = (message, evidence) => verdict(VERDICT.MISSING_INFO, message, evidence);
export const needReview = (message, evidence) => verdict(VERDICT.NEED_REVIEW, message, evidence);
export const notSatisfied = (message, evidence) => verdict(VERDICT.NOT_SATISFIED, message, evidence);
export const undetermined = (message, evidence) => verdict(VERDICT.UNDETERMINED, message, evidence);

/**
 * 汇总多个判断结果，得到一条综合结论。
 * 口径（第十五章「多问题如何汇总」）：
 *   · 出现 UNDETERMINED，综合为 UNDETERMINED —— 数据不可用时不得下任何确定结论；
 *   · 否则出现 NOT_SATISFIED，综合为 NOT_SATISFIED；
 *   · 否则出现 NEED_REVIEW，综合为 NEED_REVIEW；
 *   · 否则出现 MISSING_INFO，综合为 MISSING_INFO；
 *   · 全部 PASS 才是 PASS。
 * 综合结论只用于排序与提示，不能抵消预算、余额、权限这类硬约束。
 *
 * @param {Array<{verdict:string,message:string}>} items
 * @param {string} [okMessage] 全部通过时的文案
 */
export function mergeVerdicts(items, okMessage = '全部检查通过') {
  const order = [VERDICT.UNDETERMINED, VERDICT.NOT_SATISFIED, VERDICT.NEED_REVIEW, VERDICT.MISSING_INFO];
  const problems = [];
  for (const code of order) {
    for (const it of items) {
      if (it && it.verdict === code) problems.push(it);
    }
    if (problems.length) {
      const top = problems[0].verdict;
      return verdict(top, problems.map((p) => p.message).join('；'), {
        mergedFrom: items.map((i) => i.verdict),
        problemCount: problems.length,
      });
    }
  }
  return pass(okMessage, { mergedFrom: items.map((i) => (i ? i.verdict : null)) });
}
