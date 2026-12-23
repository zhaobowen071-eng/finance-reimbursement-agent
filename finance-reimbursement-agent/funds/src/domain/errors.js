// errors.js · 业务异常基类
// 责任人 C   版本 V1.0   日期 2026-10-18
// 为什么需要统一基类
//   第十四章要求「匹配到、未匹配到、存在多候选、数据不可用和检查未完成
//   应分别表达」。落到代码上就是：业务上「不允许」和基础设施「不可用」
//   必须能被上层区分开——前者要给报销人具体的处置路径，后者只能说
//   「暂时无法判断」，绝不能把故障当成申请违规。
//   因此所有业务异常都带 isAppError 标记与稳定的 code，HTTP 层按 code
//   映射状态码；其余未标记的异常一律视为基础设施故障。

/**
 * 业务异常基类。
 * @property {string} code    稳定错误码，前端与测试都按它断言，不依赖中文文案
 * @property {number} httpStatus 建议的 HTTP 状态码
 * @property {object|null} detail 结构化细节（字段名、实际值、允许值等）
 */
export class AppError extends Error {
  constructor(message, code = 'BIZ_ERROR', { httpStatus = 400, detail = null } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.detail = detail;
    this.isAppError = true;
  }

  /** 转成对外 JSON。 */
  toJSON() {
    return { ok: false, code: this.code, message: this.message, detail: this.detail };
  }
}

/**
 * 并发冲突：版本不匹配或条件更新未命中。
 * 依据第十七章：「两张申请争用同一票据或余额时，只能由成功事务获得占用，
 * 另一张返回具体冲突并刷新数据。」→ HTTP 409，前端提示刷新后重试。
 */
export class ConflictError extends AppError {
  constructor(message = '数据已被其他操作修改，请刷新后重试', detail = null, code = 'CONCURRENT_UPDATE') {
    super(message, code, { httpStatus: 409, detail });
    this.name = 'ConflictError';
  }
}

/**
 * 状态机不允许的迁移，或业务硬约束不满足。HTTP 409。
 *
 * 第三个参数允许细分错误码：默认 STATUS_ILLEGAL（状态机拒绝），
 * 但「预算不足」「余额不足」这类硬约束对报销人的处置路径完全不同——
 * 前者要去找预算管理员调剂，后者要先核销或还款。
 * 前端与测试都按 code 断言，不依赖中文文案（第十五章：硬约束不可被综合评分抵消）。
 */
export class StateError extends AppError {
  constructor(message, detail = null, code = 'STATUS_ILLEGAL') {
    super(message, code, { httpStatus: 409, detail });
    this.name = 'StateError';
  }
}

/** 金额非法。HTTP 400。 */
export class MoneyError extends AppError {
  constructor(message, code = 'AMOUNT_INVALID', detail = null) {
    super(message, code, { httpStatus: 400, detail });
    this.name = 'MoneyError';
  }
}

/** 权限/授权不足。HTTP 403。由 A 模块的策略填充，C 只负责拒绝并留钩子。 */
export class PermissionError extends AppError {
  constructor(message = '当前账号无权执行该操作', detail = null) {
    super(message, 'PERMISSION_DENIED', { httpStatus: 403, detail });
    this.name = 'PermissionError';
  }
}

/** 记录不存在。HTTP 404。 */
export class NotFoundError extends AppError {
  constructor(message = '记录不存在', detail = null) {
    super(message, 'NOT_FOUND', { httpStatus: 404, detail });
    this.name = 'NotFoundError';
  }
}

/**
 * 数据库/依赖不可用。HTTP 503，对外表达为 UNDETERMINED。
 * 与业务异常严格分开：这一类不允许被解释成「申请不合规」。
 */
export class DbUnavailableError extends AppError {
  constructor(message = '数据库暂不可用，暂时无法判断', detail = null) {
    super(message, 'DB_UNAVAILABLE', { httpStatus: 503, detail });
    this.name = 'DbUnavailableError';
    this.verdict = 'UNDETERMINED';
  }
}
