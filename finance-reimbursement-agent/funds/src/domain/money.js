// money.js · 金额领域原语（模块C 全组统一口径）
// 责任人 C   版本 V1.0   日期 2026-10-18
// 为什么必须有这一层
//   《完整业务逻辑》第九章明确要求：「金额使用明确精度的十进制或整数分，
//   不以模型生成的文本记金额」。JavaScript 的 Number 是 IEEE-754 双精度，
//   0.1 + 0.2 !== 0.3，一旦用元为单位做加减，累计误差会直接写进台账。
//   因此本模块规定：
//     · 数据库列一律 *_cents，类型 INTEGER/BIGINT，单位「分」；
//     · 服务层内部一律使用 Number 整数分（本项目金额上限远小于 2^53，安全）；
//     · 只有在 HTTP 边界才转成两位小数字符串，且转换只允许走本文件；
//     · 任何一次算术都要经过本文件的函数，以便集中做非负与整数校验。
// 边界口径（第九章 / 第二十二章验收）
//   · 金额必须是「整数分」，不接受 1.005 元这类无法用分精确表达的值；
//   · 申请金额、票面金额必须 > 0；批准/冲抵/补付允许 = 0，但不得为负；
//   · 余额与占用保持非负，同一笔钱不能同时记为核销和还款。

import { MoneyError } from '../domain/errors.js';

export { MoneyError };

const MAX_SAFE_CENTS = Number.MAX_SAFE_INTEGER;

/**
 * 判断一个值是否为「安全的整数分」。
 * @param {unknown} v
 * @returns {boolean}
 */
export function isIntegerCents(v) {
  return typeof v === 'number' && Number.isSafeInteger(v);
}

/**
 * 断言整数分，否则抛 AMOUNT_INVALID。
 * @param {unknown} v
 * @param {string} field 字段名，用于错误定位
 * @returns {number}
 */
export function assertCents(v, field = '金额') {
  if (!isIntegerCents(v)) {
    throw new MoneyError(
      `${field} 必须是整数「分」（收到 ${typeof v === 'number' ? String(v) : JSON.stringify(v)}）`,
      'AMOUNT_INVALID',
      { field, received: v }
    );
  }
  return v;
}

/**
 * 断言非负整数分。余额、占用、核销、还款均适用。
 * @param {unknown} v
 * @param {string} field
 * @returns {number}
 */
export function assertNonNegativeCents(v, field = '金额') {
  assertCents(v, field);
  if (v < 0) {
    throw new MoneyError(`${field} 不得为负（收到 ${v} 分）`, 'AMOUNT_NEGATIVE', { field, received: v });
  }
  return v;
}

/**
 * 断言正整数分。申请金额、票面金额、发放金额适用。
 * @param {unknown} v
 * @param {string} field
 * @returns {number}
 */
export function assertPositiveCents(v, field = '金额') {
  assertCents(v, field);
  if (v <= 0) {
    throw new MoneyError(`${field} 必须大于 0（收到 ${v} 分）`, 'AMOUNT_NOT_POSITIVE', { field, received: v });
  }
  return v;
}

/**
 * 把「元」解析为整数分。这是唯一允许把外部输入变成金额的入口。
 *
 * 接受：
 *   · 数字        12.34  -> 1234
 *   · 字符串      "12.34" / " 12.34 " / "1,234.56" -> 123456
 *   · 整数分标记  { cents: 1234 } -> 1234（供内部调用，避免二次换算）
 * 拒绝：
 *   · 超过两位小数（1.005 元无法用分精确表达，宁可拒绝也不静默四舍五入）
 *   · NaN / Infinity / 空串 / null / undefined / 布尔 / 数组
 *
 * @param {number|string|{cents:number}} input
 * @param {string} field 字段名，用于错误定位
 * @returns {number} 整数分
 */
export function parseMoneyToCents(input, field = '金额') {
  if (input !== null && typeof input === 'object' && 'cents' in input) {
    return assertCents(input.cents, field);
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) {
      throw new MoneyError(`${field} 不是有限数值`, 'AMOUNT_INVALID', { field, received: input });
    }
    return scaleYuanToCents(input, field);
  }
  if (typeof input === 'string') {
    const s = input.trim().replace(/,/g, '');
    if (s === '') {
      throw new MoneyError(`${field} 不能为空`, 'AMOUNT_REQUIRED', { field });
    }
    if (!/^-?\d+(\.\d+)?$/.test(s)) {
      throw new MoneyError(`${field} 格式非法：「${input}」，只允许十进制数字与最多两位小数`,
        'AMOUNT_FORMAT', { field, received: input });
    }
    return scaleYuanToCents(Number(s), field, s);
  }
  throw new MoneyError(`${field} 类型非法（${typeof input}）`, 'AMOUNT_INVALID', { field, received: input });
}

/**
 * 元 → 分。用字符串切片而不是浮点乘法，避免 12.34 * 100 = 1233.9999...。
 * @param {number} yuan
 * @param {string} field
 * @param {string} [raw] 原始字符串，用于精确取小数位
 * @returns {number}
 */
function scaleYuanToCents(yuan, field, raw) {
  const text = raw !== undefined ? raw : String(yuan);
  const neg = text.startsWith('-');
  const abs = neg ? text.slice(1) : text;
  const [intPart, fracPart = ''] = abs.split('.');
  if (fracPart.length > 2) {
    throw new MoneyError(
      `${field} 小数位超过两位：「${text}」。金额以「分」为最小单位，请改用可精确表达的金额`,
      'AMOUNT_PRECISION', { field, received: text }
    );
  }
  const frac = (fracPart + '00').slice(0, 2);
  const cents = Number(intPart) * 100 + Number(frac);
  if (!Number.isSafeInteger(cents)) {
    throw new MoneyError(`${field} 超出可表示范围`, 'AMOUNT_OVERFLOW', { field, received: text });
  }
  return neg ? -cents : cents;
}

/**
 * 整数分 → 两位小数字符串。HTTP 边界的唯一出口。
 * 例：123456 -> "1234.56"；-500 -> "-5.00"；0 -> "0.00"
 * @param {number} cents
 * @returns {string}
 */
export function formatCents(cents) {
  assertCents(cents, '金额');
  const neg = cents < 0;
  const abs = Math.abs(cents);
  const yuan = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${neg ? '-' : ''}${yuan}.${frac}`;
}

/**
 * 整数分 → 带千分位与单位的展示串，仅用于页面与报告文案，不得回写数据库。
 * 例：123456 -> "1,234.56 元"
 * @param {number} cents
 * @param {string} [currency]
 * @returns {string}
 */
export function formatCentsDisplay(cents, currency = 'CNY') {
  const s = formatCents(cents);
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  const [i, f] = body.split('.');
  const grouped = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const unit = currency === 'CNY' ? '元' : ` ${currency}`;
  return `${neg ? '-' : ''}${grouped}.${f}${unit}`;
}

/** 加法：结果必须是安全整数。 */
export function addCents(a, b, field = '金额合计') {
  assertCents(a, field);
  assertCents(b, field);
  const r = a + b;
  if (!Number.isSafeInteger(r)) throw new MoneyError(`${field} 溢出`, 'AMOUNT_OVERFLOW', { a, b });
  if (r > MAX_SAFE_CENTS) throw new MoneyError(`${field} 溢出`, 'AMOUNT_OVERFLOW', { a, b });
  return r;
}

/** 减法：结果可能为负，由调用方决定是否断言非负。 */
export function subCents(a, b, field = '金额差') {
  assertCents(a, field);
  assertCents(b, field);
  const r = a - b;
  if (!Number.isSafeInteger(r)) throw new MoneyError(`${field} 溢出`, 'AMOUNT_OVERFLOW', { a, b });
  return r;
}

/** 多项求和，逐项校验。 */
export function sumCents(values, field = '金额合计') {
  let acc = 0;
  for (const v of values) acc = addCents(acc, assertCents(v, field), field);
  return acc;
}

/** 取小值，两侧都必须是整数分。用于 O = min(E, 本单可用额度)。 */
export function minCents(a, b, field = '金额') {
  assertCents(a, field);
  assertCents(b, field);
  return a < b ? a : b;
}

/** 取大值。 */
export function maxCents(a, b, field = '金额') {
  assertCents(a, field);
  assertCents(b, field);
  return a > b ? a : b;
}

/**
 * 把一批对象里的金额字段统一格式化成字符串，供 HTTP 出参使用。
 * 两种命名都支持：
 *   · snake_case：以 "_cents" 结尾的字段 → 额外产出去掉该后缀的字符串字段；
 *   · camelCase ：以 "Cents" 结尾的字段 → 额外产出首字母小写、去掉 Cents 的字符串字段。
 * 服务层 row() 已把列名转成 camelCase，因此这里必须同时识别两种写法，
 * 前端才能直接拿到 "1500.00" 这样的字符串，不用各处自行除以 100。
 *
 * @param {object|Array<object>} row
 * @returns {object|Array<object>} 新对象（不修改入参）
 */
export function exposeMoney(row) {
  if (Array.isArray(row)) return row.map(exposeMoney);
  if (row === null || typeof row !== 'object') return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v;
    if (typeof v !== 'number' || !Number.isSafeInteger(v)) continue;
    if (k.endsWith('_cents')) {
      out[k.replace(/_cents$/, '')] = formatCents(v);
    } else if (/Cents$/.test(k)) {
      const base = k.replace(/Cents$/, '');
      if (!base) continue;
      out[base.charAt(0).toLowerCase() + base.slice(1)] = formatCents(v);
    }
  }
  return out;
}
