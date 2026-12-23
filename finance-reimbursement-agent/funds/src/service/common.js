// common.js · 服务层公共设施：行映射、分页、组合查询、身份与授权校验
// 责任人 C   版本 V1.0   日期 2026-10-18
// 三件事集中在这里，避免每个 service 各写一份：
//   1. snake_case 行 → camelCase 对象（数据库列名不改，服务层统一命名）；
//   2. 分页与组合查询（课程「管理类模块」硬要求：每页≥10条且≥2页、
//      组合条件≥3项、含文本与下拉输入、有效性校验）；
//   3. 身份与授权解析（规则 ID01~ID08 与第三/四章授权口径）。
//      注意：C 只提供「解析 + 校验」，最终访问控制策略归 A 模块；
//      这里留 policyHook 钩子，A 接入后替换即可，接口签名不变。

import {
  PAGE_SIZE_DEFAULT,
  PAGE_SIZE_MAX,
  PAGE_SIZE_MIN,
  nowIso,
} from '../config.js';
import { getDb, guarded } from '../db/database.js';
import { withTransaction } from '../db/tx.js';
import { AppError, NotFoundError, PermissionError } from '../domain/errors.js';
import { assertCents, parseMoneyToCents } from '../domain/money.js';
import { VERDICT, missingInfo, needReview, notSatisfied, pass } from '../domain/verdict.js';

// 一、行映射

/** snake_case → camelCase。 */
export function camelKey(k) {
  return k.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
}

/**
 * 把数据库行转成服务层对象。
 * @param {object|undefined|null} row
 * @returns {object|null}
 */
export function row(row) {
  if (row === undefined || row === null) return null;
  const out = {};
  for (const [k, v] of Object.entries(row)) out[camelKey(k)] = v;
  return out;
}

/** 批量版本。 */
export function rows(list) {
  return (list ?? []).map(row);
}

/**
 * 读取单行，读不到就抛 NotFoundError（HTTP 404）。
 * 「查无记录」与「数据库不可用」是两件事，绝不能混用同一个返回。
 */
export function mustRow(sql, params, what) {
  const r = row(getDb().prepare(sql).get(...params));
  if (!r) throw new NotFoundError(`${what}不存在`, { what });
  return r;
}

// 二、分页

/**
 * 规范化分页参数。
 * 课程要求「列表每页至少10条且至少两页」，因此 pageSize 下限固定为 10：
 * 传 1、传 5、传 0、传负数、传 "abc" 一律回到默认 10，而不是照单全收。
 * 这样即使有人想把 pageSize 调小来「凑页数」，也会被挡下。
 *
 * @param {{page?:number|string, pageSize?:number|string}} q
 * @returns {{page:number, pageSize:number, offset:number, limit:number, adjusted:string[]}}
 */
export function normalizePage(q = {}) {
  const adjusted = [];
  let page = Number.parseInt(q.page ?? 1, 10);
  if (!Number.isFinite(page) || page < 1) {
    if (q.page !== undefined && q.page !== null && q.page !== '') adjusted.push(`page=${q.page} 非法，已回到第 1 页`);
    page = 1;
  }
  let pageSize = Number.parseInt(q.pageSize ?? PAGE_SIZE_DEFAULT, 10);
  if (!Number.isFinite(pageSize)) {
    adjusted.push(`pageSize=${q.pageSize} 非法，已按默认 ${PAGE_SIZE_DEFAULT} 条/页`);
    pageSize = PAGE_SIZE_DEFAULT;
  } else if (pageSize < PAGE_SIZE_MIN) {
    adjusted.push(`pageSize=${pageSize} 低于课程要求的每页最少 ${PAGE_SIZE_MIN} 条，已上调为 ${PAGE_SIZE_MIN}`);
    pageSize = PAGE_SIZE_MIN;
  } else if (pageSize > PAGE_SIZE_MAX) {
    adjusted.push(`pageSize=${pageSize} 超过上限 ${PAGE_SIZE_MAX}，已下调`);
    pageSize = PAGE_SIZE_MAX;
  }
  return { page, pageSize, offset: (page - 1) * pageSize, limit: pageSize, adjusted };
}

/**
 * 规范化「判断时点」入参。
 *
 * 有效期比较走的是字符串序（valid_from <= at < valid_to），所以 at 必须与
 * sys_delegation.valid_from / valid_to 同格式——两者存的是完整 UTC ISO-8601
 * （形如 2026-10-01T00:00:00.000Z）。若调用方只给日期「2026-10-01」（HTTP 查询串
 * 和其他模块的编排代码很容易这么传），字符串序会把它判成早于当天 00:00，
 * 结果生效日当天反而不通过、失效日当天反而通过，与第三章「含生效、不含失效」
 * 的口径正好相反。这里统一补到当日 00:00:00.000Z，两种写法结论一致。
 *
 * 只补齐、不猜测：无法识别的字符串原样返回，让比较逻辑给出「不在区间内」，
 * 而不是悄悄换成当前时间——把「时点填错」伪装成「此刻的判断」会掩盖真实问题。
 *
 * @param {string} [at] 判断时点；缺省取当前时间
 * @returns {string} 完整 UTC ISO-8601 时间戳
 */
export function normalizeAt(at) {
  const s = String(at ?? '').trim();
  if (!s) return nowIso();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00.000Z`;
  return s;
}

/**
 * 组合查询条件构造器。
 * 约定：调用方声明「允许哪些条件」，本函数只拼装白名单内的条件，
 * 未在白名单里的参数一律忽略——避免把用户输入直接拼进 SQL。
 * 所有值都通过占位符绑定，不做字符串拼接。
 */

/** 把用户输入转成安全的 LIKE 模式（转义 % _ \，两侧加 %）。 */
export function likePattern(value) {
  const v = String(value ?? '').trim().replace(/[\\%_]/g, (m) => '\\' + m);
  return `%${v}%`;
}

export class QueryBuilder {
  constructor(baseSql, { countSql = null } = {}) {
    this.baseSql = baseSql;
    this.countSql = countSql;
    this.where = [];
    this.params = [];
    this.orderBy = null;
  }

  /** 等值条件；值为空串/null/undefined 时自动跳过。 */
  eq(column, value) {
    if (value === undefined || value === null || String(value).trim() === '') return this;
    this.where.push(`${column} = ?`);
    this.params.push(String(value).trim());
    return this;
  }

  /** 模糊匹配（文本输入框用）。自动加 %，并转义用户输入的 % 与 _。 */
  like(column, value) {
    if (value === undefined || value === null || String(value).trim() === '') return this;
    const v = String(value).trim().replace(/[\\%_]/g, (m) => '\\' + m);
    this.where.push(`${column} LIKE ? ESCAPE '\\'`);
    this.params.push(`%${v}%`);
    return this;
  }

  /** 多列 OR 模糊匹配（「工号或姓名」这类组合文本框用）。 */
  likeAny(columns, value) {
    if (value === undefined || value === null || String(value).trim() === '') return this;
    const pat = likePattern(value);
    this.where.push(`(${columns.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    this.params.push(...columns.map(() => pat));
    return this;
  }

  /** IN 条件；数组为空时跳过。 */
  in(column, values) {
    const list = (Array.isArray(values) ? values : values ? [values] : [])
      .filter((v) => v !== undefined && v !== null && String(v).trim() !== '');
    if (!list.length) return this;
    this.where.push(`${column} IN (${list.map(() => '?').join(',')})`);
    this.params.push(...list.map(String));
    return this;
  }

  /** 数值下限（金额筛选，单位分）。 */
  gte(column, value, field = column) {
    if (value === undefined || value === null || value === '') return this;
    const n = Number(value);
    if (!Number.isFinite(n)) throw new AppError(`${field} 必须是数字`, 'FILTER_INVALID',
      { httpStatus: 400, detail: { field, received: value } });
    this.where.push(`${column} >= ?`);
    this.params.push(Math.trunc(n));
    return this;
  }

  /** 数值上限。 */
  lte(column, value, field = column) {
    if (value === undefined || value === null || value === '') return this;
    const n = Number(value);
    if (!Number.isFinite(n)) throw new AppError(`${field} 必须是数字`, 'FILTER_INVALID',
      { httpStatus: 400, detail: { field, received: value } });
    this.where.push(`${column} <= ?`);
    this.params.push(Math.trunc(n));
    return this;
  }

  /** 原始条件（仅供服务层内部使用，禁止直接透传用户输入）。 */
  raw(sql, params = []) {
    this.where.push(sql);
    this.params.push(...params);
    return this;
  }

  order(sql) {
    this.orderBy = sql;
    return this;
  }

  whereClause() {
    return this.where.length ? `WHERE ${this.where.join(' AND ')}` : '';
  }

  /** 执行分页查询，返回课程要求的完整分页信息。 */
  page(db, pageOpt) {
    const { page, pageSize, offset, limit, adjusted } = pageOpt;
    const order = this.orderBy ?? 'ORDER BY 1';
    const list = rows(db.prepare(`${this.baseSql} ${this.whereClause()} ${order} LIMIT ? OFFSET ?`)
      .all(...this.params, limit, offset));
    const total = db.prepare(`${this.countSql ?? this.baseSql} ${this.whereClause()}`)
      .get(...this.params).total ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    return {
      items: list,
      pagination: {
        page, pageSize, total, totalPages,
        offset, returned: list.length,
        hasPrev: page > 1,
        hasNext: page < totalPages,
        // 标记分页结果是否满足每页至少 10 条、至少两页的条件。
        meetsCourseRule: pageSize >= PAGE_SIZE_MIN && total > pageSize,
        adjusted,
      },
    };
  }

  /** 不分页，取全部（导出、下拉候选用）。 */
  all(db) {
    return rows(db.prepare(`${this.baseSql} ${this.whereClause()} ${this.orderBy ?? ''}`).all(...this.params));
  }
}

// 三、身份与授权（规则 ID01~ID08 / 第三、四章）

/**
 * 访问控制策略钩子。
 * 原型阶段：只校验「工号存在且员工状态可用」，处理动作权限按 operationKind 粗分。
 * A 模块接入后：把本函数替换为读 A 的权限表即可，调用方不需要改。
 *
 * @type {(ctx:{operator:object, operationKind:string, action:string, target?:object}) => void}
 */
export let policyHook = ({ operator, operationKind, action }) => {
  if (operator.empStatus !== 'ACTIVE') {
    throw new PermissionError(
      `员工 ${operator.empNo}（${operator.empName}）当前状态为 ${operator.empStatus}，` +
      `不能执行 ${action}；历史已合法提交的业务不受影响，但需先核实身份状态`,
      { empNo: operator.empNo, empStatus: operator.empStatus, action });
  }
  // 受控处理动作：审批、发放、付款、到账确认、核销确认、结清认定、对账处理
  // 后两项（SETTLE / RECON_HANDLE）也是受控动作，理由与前面几项一致：
  //   · 结清认定会把事项置为 SETTLED，之后该事项不再接受新的核销与还款，
  //     认定错了等于把一笔没收回来的备用金从台账上「洗白」，不可逆；
  //   · 对账事项的 RESOLVED 直接决定 open_recon_cnt 能否归零，
  //     而 open_recon_cnt 是结清判断的必要条件之一（第十八章）。
  // 两者都必须由具备财务处理权限的人做，代办授权不授予。
  const CONTROLLED = new Set([
    'APPROVE', 'REJECT', 'DISBURSE', 'CONFIRM_ARRIVAL', 'WO_CONFIRM', 'PAY',
    'SETTLE', 'RECON_HANDLE',
  ]);
  if (CONTROLLED.has(operationKind) && !operator.canHandleControlled) {
    throw new PermissionError(
      `${action} 属于受控处理动作，需要财务处理权限；代办授权本身不授予该权限` +
      `（《完整业务逻辑》第一章「业务身份与处理权限」）`,
      { empNo: operator.empNo, operationKind, action });
  }
};

/** 替换策略钩子（A 模块接入点）。 */
export function setPolicyHook(fn) {
  if (typeof fn !== 'function') throw new AppError('policyHook 必须是函数', 'HOOK_INVALID');
  policyHook = fn;
}

/**
 * 执行访问控制检查。所有服务层动作在真正读写之前都要调一次。
 * 失败抛 PermissionError（HTTP 403），不返回 verdict —— 权限不是「建议」，
 * 而是硬约束（第十五章：综合分数不能抵消必需材料、预算或权限的硬约束）。
 *
 * @param {{operator:object, operationKind:string, action:string, target?:object}} ctx
 */
export function enforcePolicy(ctx) {
  policyHook(ctx);
}

/**
 * 按工号解析登录身份。
 * 规则 ID01：发起人来自登录身份；ID03：工号与姓名取自同一条员工记录。
 * 「财务处理权限」原型口径：FIN 部门（财务部）的在职员工。
 * 这一条是模拟约定，A 模块的权限表接入后以 A 为准，见 docs/C1。
 *
 * @param {string} empNo
 * @returns {{empId:number, empNo:string, empName:string, deptCode:string, deptName:string,
 *            position:string, empStatus:string, canHandleControlled:boolean}}
 */
export function resolveOperator(empNo) {
  if (!empNo || String(empNo).trim() === '') {
    throw new PermissionError('未提供登录身份（X-Emp-No），无法确定发起人', { code: 'IDENTITY_REQUIRED' });
  }
  const e = row(getDb().prepare(
    `SELECT emp_id, emp_no, emp_name, dept_code, dept_name, position, emp_status
       FROM sys_employee WHERE emp_no = ?`).get(String(empNo).trim()));
  if (!e) {
    throw new PermissionError(`工号 ${empNo} 在员工记录中不存在；姓名相同不能作为同一人的判据`,
      { empNo, code: 'EMPLOYEE_NOT_FOUND' });
  }
  return {
    ...e,
    // 原型模拟约定：财务部在职员工具备审批/发放/到账确认等受控处理权限
    canHandleControlled: e.deptCode === 'FIN' && e.empStatus === 'ACTIVE',
  };
}

/**
 * 校验一条代办授权是否覆盖「本次操作」。
 * 依据第三章「每次操作的有效性判断」，五个条件必须同时成立：
 *   1. 当前登录账号 = 授权中的发起人（agent）；
 *   2. 单据归属人 = 授权中的归属人（owner）；
 *   3. 业务、事项及操作在授权范围内；
 *   4. 当前时间处于有效期（含生效时点、不含失效时点）；
 *   5. 授权未被撤销。
 *
 * @param {object} p
 * @param {string} p.delegNo        指定授权编号；不传则在该 owner→agent 的有效授权中查找
 * @param {number} p.ownerEmpId
 * @param {number} p.agentEmpId
 * @param {string} p.bizScope        DAILY / TRAVEL / ADVANCE
 * @param {string} p.op              FILL / UPLOAD / SUBMIT / SUPPLEMENT / WITHDRAW
 * @param {string|null} [p.matterNo] 限定事项时的实际事项号
 * @param {string} [p.at]            判断时点，默认当前时间
 * @returns {{valid:boolean, verdict:object, delegation:object|null}}
 */
export function checkDelegation(p) {
  const at = normalizeAt(p.at);
  const db = getDb();
  const sql = p.delegNo
    ? `SELECT * FROM sys_delegation WHERE deleg_no = ?`
    : `SELECT * FROM sys_delegation
        WHERE owner_emp_id = ? AND agent_emp_id = ? AND deleg_status = 'ACTIVE'
        ORDER BY valid_to DESC`;
  const params = p.delegNo ? [p.delegNo] : [p.ownerEmpId, p.agentEmpId];
  const list = rows(db.prepare(sql).all(...params));

  if (!list.length) {
    return { valid: false, delegation: null,
      verdict: notSatisfied(
        `未找到「归属人 ${p.ownerEmpId} 授权发起人 ${p.agentEmpId}」的有效授权记录；` +
        `同部门、上下级、同项目或能搜索到员工，都不自动产生代办权限`,
        { rule: '第三章 授权边界', at }) };
  }
  // 存在多条有效授权时，只要有一条完全覆盖即通过；否则报「多候选/范围不足」
  const problems = [];
  for (const d of list) {
    const biz = String(d.bizScope).split(',').map((s) => s.trim());
    const ops = String(d.opScope).split(',').map((s) => s.trim());
    if (d.delegStatus !== 'ACTIVE') { problems.push(`${d.delegNo} 状态为 ${d.delegStatus}`); continue; }
    if (Number(d.ownerEmpId) !== Number(p.ownerEmpId)) { problems.push(`${d.delegNo} 归属人不符`); continue; }
    if (Number(d.agentEmpId) !== Number(p.agentEmpId)) { problems.push(`${d.delegNo} 发起人不符`); continue; }
    if (!biz.includes(p.bizScope)) { problems.push(`${d.delegNo} 业务范围仅含 ${biz.join('/')}，不含 ${p.bizScope}`); continue; }
    if (!ops.includes(p.op)) { problems.push(`${d.delegNo} 操作范围仅含 ${ops.join('/')}，不含 ${p.op}`); continue; }
    if (d.matterNo && d.matterNo !== p.matterNo) {
      problems.push(`${d.delegNo} 仅限事项 ${d.matterNo}，本次事项为 ${p.matterNo}`); continue;
    }
    if (!(d.validFrom <= at && at < d.validTo)) {
      problems.push(`${d.delegNo} 有效期 ${d.validFrom} ~ ${d.validTo}，判断时点 ${at} 不在区间内（含生效、不含失效）`);
      continue;
    }
    return { valid: true, delegation: d,
      verdict: pass(`授权 ${d.delegNo} 覆盖本次操作（业务 ${p.bizScope}、操作 ${p.op}` +
        `${p.matterNo ? `、事项 ${p.matterNo}` : ''}），有效期 ${d.validFrom} ~ ${d.validTo}`,
        { delegNo: d.delegNo, delegVersion: d.version, checkedAt: at,
          rule: '第三章 每次操作的有效性判断' }) };
  }
  return { valid: false, delegation: null,
    verdict: notSatisfied(`代办授权不覆盖本次操作：${problems.join('；')}`,
      { rule: '第三章 每次操作的有效性判断', at, candidates: list.map((d) => d.delegNo) }) };
}

/**
 * 解析「谁办理、费用归谁」。
 *   · 本人办理：发起人 = 归属人（关联同一员工记录）；
 *   · 授权代办：发起人 ≠ 归属人，且必须存在覆盖本次操作的有效授权。
 * 归属人以工号定位（ID03），姓名只做展示与二次核对，不作为判据。
 *
 * @param {object} p
 * @param {string} p.loginEmpNo   登录身份（不可被页面改写）
 * @param {'SELF'|'DELEGATE'} p.handleMode
 * @param {string} [p.ownerEmpNo] 代办时必填
 * @param {string} p.bizScope     DAILY / TRAVEL / ADVANCE
 * @param {string} p.op           FILL / SUBMIT / ...
 * @param {string|null} [p.matterNo]
 * @param {string} [p.at]
 * @returns {{applicant:object, owner:object, delegation:object|null, verdict:object}}
 */
export function resolveHandler(p) {
  const at = normalizeAt(p.at);
  const applicant = resolveOperator(p.loginEmpNo);

  if (p.handleMode === 'SELF') {
    return {
      applicant, owner: applicant, delegation: null,
      verdict: pass(`本人办理：发起人 ${applicant.empNo}（${applicant.empName}）即归属人`,
        { handleMode: 'SELF', empId: applicant.empId, checkedAt: at }),
    };
  }
  if (p.handleMode !== 'DELEGATE') {
    return { applicant, owner: null, delegation: null,
      verdict: missingInfo(`办理方式非法：${p.handleMode}，只允许 SELF（本人办理）或 DELEGATE（授权代办）`,
        { handleMode: p.handleMode }) };
  }
  if (!p.ownerEmpNo || String(p.ownerEmpNo).trim() === '') {
    return { applicant, owner: null, delegation: null,
      verdict: missingInfo('授权代办必须指定归属人工号；发起人的一段授权说明不足以自行取得权限',
        { handleMode: 'DELEGATE' }) };
  }
  const owner = (() => {
    try { return resolveOperator(p.ownerEmpNo); }
    catch (e) { return { error: e }; }
  })();
  if (owner.error) {
    return { applicant, owner: null, delegation: null,
      verdict: notSatisfied(owner.error.message, { code: owner.error.code }) };
  }
  if (owner.empId === applicant.empId) {
    return { applicant, owner, delegation: null,
      verdict: needReview(
        `办理方式为「授权代办」，但发起人 ${applicant.empNo} 与归属人 ${owner.empNo} 是同一员工记录，` +
        `应改为「本人办理」`, { handleMode: 'DELEGATE', empId: owner.empId }) };
  }
  const d = checkDelegation({
    ownerEmpId: owner.empId, agentEmpId: applicant.empId,
    bizScope: p.bizScope, op: p.op, matterNo: p.matterNo ?? null, at,
  });
  return { applicant, owner, delegation: d.delegation, verdict: d.verdict };
}

/** 统一的「金额入参校验」，把 parseMoney 的错误收敛成同一套码。 */
export function requireCents(value, field) {
  return assertCents(value, field);
}

/**
 * 列表筛选条件的「元 → 分」换算。
 * 三个台账（申领/事项/预算）都要用，因此收敛到一处，避免各写一份、各错一份。
 *
 * 为什么不用 Math.round(Number(s) * 100)：
 *   IEEE-754 下 8.20 * 100 = 819.9999999999999，round 之后虽然是 820，
 *   但 1.005、2.675 这类值会稳定偏一位，筛选边界就会静默漏掉或多出一条记录。
 *   parseMoneyToCents 用字符串切片取整数与两位小数，不做浮点乘法。
 *
 * 错误码统一为 FILTER_INVALID（400）而不是 AMOUNT_FORMAT：
 *   筛选条件写错是「请求参数不合法」，不是「金额本身不合法」，两者要能区分。
 *
 * @param {number|string} v
 * @param {string} field 字段中文名，用于错误定位
 * @returns {number} 整数分
 */
export function yuanToCentsFilter(v, field) {
  try {
    return parseMoneyToCents(v, field);
  } catch (e) {
    throw new AppError(`${field}必须是数字（元，最多两位小数），收到「${v}」`, 'FILTER_INVALID',
      { httpStatus: 400, detail: { field, received: v, cause: e.code } });
  }
}

/**
 * 成对金额入参的统一读取：`<name>Cents` 按整数「分」，`<name>` 按「元」。
 *
 * 为什么必须有这一个入口：parseMoneyToCents 把数字一律当「元」再 ×100，
 * 这对 amount / amountApplied 这类以元为单位的字段是对的；但若拿它去读
 * 名为 expenseApprovedCents 的字段，传 150000 会被算成 15000000 分——
 * 字段名承诺的是「分」，实现却按「元」放大了 100 倍。金额放大 100 倍是本系统
 * 最危险的一类错误：它不报错、不越界，只是安静地算错钱。因此约定凡 *Cents
 * 字段一律走本函数，先看 *Cents（整数分，assertCents 校验），没有再看元字段。
 *
 * 与 advance.disburse（amountCents/amount）、repayment（amountCents/amount）
 *
 * HTTP 查询串里的整数分会是字符串（"150000"）。整数分不涉及小数位，用 Number
 * 直转不引入浮点误差；转不成整数的仍由 assertCents 报错，绝不做「猜成元」的
 * 兜底——单位猜错的代价就是 100 倍金额事故。
 *
 * @param {object} src 入参对象
 * @param {string} centsKey 整数分的字段名，如 'expenseApprovedCents'
 * @param {string} yuanKey  元的字段名，如 'expenseApproved'
 * @param {string} field    字段中文名，用于错误定位
 * @returns {number} 整数分
 */
export function readMoneyCents(src, centsKey, yuanKey, field) {
  const c = src?.[centsKey];
  if (c !== undefined && c !== null && c !== '') {
    const n = (typeof c === 'string' && /^-?\d+$/.test(c.trim())) ? Number(c.trim()) : c;
    return assertCents(n, field);
  }
  // 两个都没给时交给 parseMoneyToCents 抛错，让「没填金额」与「金额格式错」
  // 共用同一套 AMOUNT_* 错误码，不再另立一套。
  return parseMoneyToCents(src?.[yuanKey], field);
}

/**
 * 成对金额入参里是否至少给了一个（配合 readMoneyCents 使用）。
 * 需要「没给就回落到单据/测算值」的场合先用它判断，再决定要不要调
 * readMoneyCents——直接调会因为两个字段都空而抛 AMOUNT_INVALID，
 * 把「未指定，用默认值」误报成「金额填错了」。
 *
 * @param {object} src
 * @param {string} centsKey 整数分字段名
 * @param {string} yuanKey  元字段名
 * @returns {boolean}
 */
export function hasMoneyInput(src, centsKey, yuanKey) {
  return [src?.[centsKey], src?.[yuanKey]]
    .some((v) => v !== undefined && v !== null && v !== '');
}

// 四、写操作统一入口

/**
 * 受控写事务 + 故障分类。F11~F15 的所有写动作都从这里进入。
 *
 * 为什么要再包一层，而不是直接调 withTransaction：
 *   第十四章要求「数据不可用」与「业务不允许」必须分别表达。
 *   withTransaction 抛出的业务异常（AppError 子类）带有稳定 code，HTTP 层
 *   按 code 映射 4xx；但 sqlite 驱动本身抛出的 ERR_SQLITE_ERROR 没有 code，
 *   若直接冒泡到 HTTP 层就会变成无差别的 500，看不出是「服务坏了」还是「代码有 bug」。
 *   guarded() 把后者统一收敛成 DB_UNAVAILABLE / 503，对外即 UNDETERMINED，
 *   并且回滚已由 withTransaction 内部完成，本函数只做分类，不改变事务边界。
 *
 * @param {(db:object)=>any} fn 事务体；抛异常即整笔回滚
 * @param {{name?:string, what?:string}} [opt] name 写入 sys_op_log 的事务/存储过程名，
 *                                             what 用于故障文案
 */
export function writeTx(fn, { name = 'tx', what } = {}) {
  return guarded(() => withTransaction(fn, { name }), what ?? `财务写操作（${name}）`);
}

export { VERDICT };
