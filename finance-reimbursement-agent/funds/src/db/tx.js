// tx.js · 事务、幂等、条件更新与单号生成
// 责任人 C   版本 V1.0   日期 2026-10-18
// 依据《完整业务逻辑》第十七章「一次正式提交的顺序」，本文件把五步固化成
// 可复用的原语，避免每个业务函数各写一遍、各错一遍：
//   1. 验证身份/权限/版本/幂等键     → idempotent() + assertVersion()
//   2. 受控事务中重读动态数据         → withTransaction()（BEGIN IMMEDIATE 取写锁）
//   3. 按确定规则计算                 → domain/balance.js、domain/budget.js（纯函数）
//   4. 同一事务写入，任一冲突全回滚   → conditionalUpdate() + withSavepoint()
//   5. 成功返回唯一结果，重复到达回放 → idempotent() 的 response_json 回放
// 并发口径（第十七章）：
//   「采用数据库事务、条件更新或行级锁等可验证方式实现；
//     不以页面按钮变灰代替后台防重。」
//   SQLite 没有 SELECT ... FOR UPDATE，用 BEGIN IMMEDIATE 在事务开始时就取
//   RESERVED 写锁，等价于把整个提交过程串行化；MySQL 版则用
//   SELECT ... FOR UPDATE 锁事项行（见 db/schema.mysql.sql 的存储过程）。
//   两者都再叠加「条件更新 + 唯一索引」，即使锁粒度不足也不会写坏数据。

import { createHash } from 'node:crypto';
import { getDb } from '../db/database.js';
import { ConflictError } from '../domain/errors.js';
import { nowIso } from '../config.js';

/** 当前事务嵌套深度，用于判断 SAVEPOINT 是否必要。 */
let _depth = 0;

/**
 * 在写事务中执行 fn。
 * BEGIN IMMEDIATE 立刻申请写锁，避免「先读后写」期间被别的事务插入。
 * 嵌套调用时自动降级为 SAVEPOINT，语义仍是「要么全成、要么全不动」。
 *
 * @template T
 * @param {(db:import('node:sqlite').DatabaseSync) => T} fn
 * @param {object} [opt]
 * @param {string} [opt.name] SAVEPOINT 名称（嵌套时使用）
 * @returns {T}
 */
export function withTransaction(fn, opt = {}) {
  const db = getDb();
  if (_depth > 0) {
    const sp = opt.name ?? `sp_${_depth}_${Date.now()}`;
    db.exec(`SAVEPOINT ${sp}`);
    _depth += 1;
    try {
      const r = fn(db);
      db.exec(`RELEASE ${sp}`);
      return r;
    } catch (e) {
      try { db.exec(`ROLLBACK TO ${sp}`); db.exec(`RELEASE ${sp}`); } catch { /* 已回滚 */ }
      throw e;
    } finally {
      _depth -= 1;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  _depth = 1;
  try {
    const r = fn(db);
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 已回滚 */ }
    throw e;
  } finally {
    _depth = 0;
  }
}

/** 只读事务：保证一次查询里读到的多张表是同一时刻的快照。 */
export function withReadTransaction(fn) {
  const db = getDb();
  if (_depth > 0) return fn(db);
  db.exec('BEGIN');
  _depth = 1;
  try {
    return fn(db);
  } finally {
    try { db.exec('COMMIT'); } catch { /* ignore */ }
    _depth = 0;
  }
}

/**
 * 条件更新：命中行数必须等于期望值，否则抛 ConflictError 触发整笔回滚。
 * 所有涉及资金与状态的 UPDATE 都必须走这里，且 SQL 里必须带 version 条件。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} sql 必须形如 UPDATE ... WHERE 主键=? AND version=?
 * @param {Array} params
 * @param {object} [opt]
 * @param {number} [opt.expected=1]
 * @param {string} [opt.what] 冲突时用于错误文案，如「备用金申领单 ADV20260001」
 * @returns {{changes:number, lastInsertRowid:number}}
 */
export function conditionalUpdate(db, sql, params, opt = {}) {
  const expected = opt.expected ?? 1;
  const r = db.prepare(sql).run(...params);
  if (r.changes !== expected) {
    throw new ConflictError(
      `${opt.what ?? '记录'}已被其他操作修改或状态已变化，本次全部回滚，请刷新后重试`,
      { expectedChanges: expected, actualChanges: r.changes, sql: sql.slice(0, 120) }
    );
  }
  return r;
}

/**
 * 乐观锁版本断言：读到当前版本，与调用方声明的版本比对。
 * 依据第十七章第 1 步「拒绝未经授权或过期版本的请求」。
 *
 * @param {number|null|undefined} current 数据库里的版本
 * @param {number|null|undefined} expected 请求带来的版本
 * @param {string} what
 */
export function assertVersion(current, expected, what = '记录') {
  if (expected === null || expected === undefined) {
    throw new ConflictError(`${what}：请求未携带版本号，无法保证不覆盖他人修改`,
      null, 'VERSION_REQUIRED');
  }
  if (Number(current) !== Number(expected)) {
    throw new ConflictError(
      `${what}：版本已变化（当前 ${current}，请求 ${expected}），请刷新后重试`,
      { currentVersion: current, expectedVersion: expected }, 'VERSION_CONFLICT');
  }
}

/** 计算入参指纹，用于识别「同幂等键但不同参数」的误用。 */
export function requestHash(payload) {
  return createHash('sha256')
    .update(JSON.stringify(payload, Object.keys(payload ?? {}).sort()))
    .digest('hex')
    .slice(0, 32);
}

/**
 * 幂等执行。
 *   · 键不存在 → 执行 fn，把结果原文写入 sys_idempotency，返回结果；
 *   · 键已存在且指纹一致 → 直接回放首次结果（不产生第二组占用）；
 *   · 键已存在但指纹不一致 → 抛 CONFLICT，提示「同键不同参」，绝不覆盖首次结果。
 *
 * 必须在 withTransaction 内部调用，保证「写业务数据」与「写幂等记录」原子。
 *
 * @template T
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{key:string, scope:string, payload:object}} idem
 * @param {() => T} fn 返回可 JSON 序列化的结果
 * @returns {{result:T, replayed:boolean, resultCode:string}}
 */
export function idempotent(db, idem, fn) {
  if (!idem?.key) {
    throw new ConflictError('资金相关写操作必须携带幂等键（idemKey），已拒绝执行',
      { scope: idem?.scope ?? null }, 'IDEM_KEY_REQUIRED');
  }
  const hash = requestHash(idem.payload ?? {});
  const hit = db.prepare('SELECT scope, request_hash, result_code, response_json FROM sys_idempotency WHERE idem_key = ?')
    .get(idem.key);
  if (hit) {
    if (hit.request_hash !== hash) {
      // 把首次登记的 scope 一起说出来：种子数据补登的历史键（request_hash 固定为
      // SEED-HISTORY，见 db/seed.sqlite.sql 第 15 节）永远不可能与真实指纹相等，
      // 命中这里的原因不是「调用方填错了参数」，而是「这个键属于一笔历史动作」。
      // 少了 scope，两种完全不同的情况会显示成同一句「同键不同参」，把人引向
      // 排查入参，而真正该做的是换一个键。
      throw new ConflictError(
        `幂等键 ${idem.key} 已被占用（原用途 ${hit.scope}，本次 ${idem.scope}），` +
        `参数指纹与首次登记不一致，已拒绝执行；如需发起新动作请换用新的幂等键`,
        { scope: idem.scope, firstScope: hit.scope, firstResultCode: hit.result_code },
        'IDEM_KEY_MISMATCH');
    }
    return { result: JSON.parse(hit.response_json), replayed: true, resultCode: hit.result_code };
  }
  const result = fn();
  db.prepare(`INSERT INTO sys_idempotency (idem_key, scope, request_hash, result_code, response_json, created_at)
              VALUES (?,?,?,?,?,?)`)
    .run(idem.key, idem.scope, hash, 'SUCCESS', JSON.stringify(result), nowIso());
  return { result, replayed: false, resultCode: 'SUCCESS' };
}

/**
 * 生成业务单号。必须在事务内调用（BEGIN IMMEDIATE 已串行化，MAX+1 不会撞号）。
 * 形如 WO2026 + 4 位序号 → WO20260026。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{table:string, column:string, prefix:string, pad?:number}} opt
 * @returns {string}
 */
export function nextBizNo(db, { table, column, prefix, pad = 4 }) {
  const sql = `SELECT COALESCE(MAX(CAST(SUBSTR(${column}, ?) AS INTEGER)), 0) AS mx
                 FROM ${table} WHERE ${column} LIKE ?`;
  const r = db.prepare(sql).get(prefix.length + 1, `${prefix}%`);
  return prefix + String((r?.mx ?? 0) + 1).padStart(pad, '0');
}

/**
 * 写处理日志。第十八章：每个动作记录实际操作账号、时间、对象版本、前后状态和原因。
 * 注意 operator_account 与「原发起人」分别保存（规则 ID04）：代办接手后，
 * 原发起人不得被覆盖，实际操作账号另记。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} e
 */
export function writeOpLog(db, e) {
  db.prepare(`INSERT INTO sys_op_log
      (biz_type, biz_no, action, operator_emp_id, operator_account, before_status, after_status,
       obj_version, amount_cents, idem_key, result, reason, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(e.bizType, e.bizNo, e.action, e.operatorEmpId ?? null, e.operatorAccount ?? null,
      e.beforeStatus ?? null, e.afterStatus ?? null, e.objVersion ?? null,
      e.amountCents ?? null, e.idemKey ?? null, e.result ?? 'SUCCESS',
      e.reason ?? null, e.at ?? nowIso());
}

/**
 * 把「读取时点 + 记录版本」附到任何财务查询结果上。
 * 依据第十四章：预审展示数据时点及版本；正式提交、审批金额调整和结算前，
 * 按对应动作重新读取。前一次预审成功不能代替当前的后台校验。
 */
export function stampRead(row, extra = {}) {
  return { ...row, readAt: nowIso(), ...extra };
}
