// database.js · 连接、启动初始化与健康检查
// 责任人 C   版本 V1.0   日期 2026-10-18
// 课程指导书要求「传统业务部分落实启动时数据库连接初始化及访问控制」。
// 指导书原文以 Java Web（监听器/过滤器）为背景；本模块用 Node.js 实现，
// 按指导书允许的「框架采用替代机制时，在设计中说明」处理，对应关系为：
//   · ServletContextListener（监听器）→ 本文件的 initDatabase()，
//     由 src/http/server.js 在 listen 之前同步调用，结果写入 sys_init_log；
//   · Filter（过滤器）              → src/http/middleware.js 的责任链，
//     身份注入与访问控制挂钩点在此，策略由 A 模块提供；
//   · 存储过程                       → SQLite 无存储过程，运行时逻辑在
//     src/db/tx.js 的事务函数中；MySQL 交付版把它们下沉为 db/schema.mysql.sql
//     的 12 个存储过程与 5 个函数，两份实现口径一致。
// 启动初始化必须做的事（缺一即视为启动失败，不允许「带病对外提供服务」）
//   1. CONN_CHECK  打开连接，SELECT 1，记录耗时；
//   2. SCHEMA      执行 db/schema.sqlite.sql（IF NOT EXISTS，可重复执行）；
//   3. INTEGRITY   PRAGMA integrity_check / foreign_key_check；
//   4. SEED        表为空时执行 db/seed.sqlite.sql（--reset 时强制执行）；
//   5. 每一步都写 sys_init_log，含脚本名、SHA-256 校验和、结果与耗时。

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename } from 'node:path';

import {
  DB_PATH,
  SCHEMA_SQLITE,
  SEED_SQLITE,
  isFaultDbUnavailable,
  nowIso,
  stdoutWrite,
} from '../config.js';
import { DbUnavailableError } from '../domain/errors.js';

/** 数据库不可用时抛出的错误（定义见 domain/errors.js）。
 *  HTTP 层必须把它映射为 UNDETERMINED / 503，而不是 500 或「无数据」。 */
export { DbUnavailableError };

let _db = null;

/**
 * 取得（必要时创建）数据库连接。
 * @param {{path?:string, readOnly?:boolean}} [opt]
 * @returns {DatabaseSync}
 */
export function getDb(opt = {}) {
  if (_db) return _db;
  const path = opt.path ?? DB_PATH;
  _db = new DatabaseSync(path, { readOnly: opt.readOnly === true });
  // 外键约束：SQLite 默认关闭，必须显式打开，否则 REFERENCES 形同虚设
  _db.exec('PRAGMA foreign_keys = ON;');
  // WAL：读写并发下读不阻塞写，便于 D 的审核链路与 C 的占用事务同时进行
  _db.exec('PRAGMA journal_mode = WAL;');
  _db.exec('PRAGMA busy_timeout = 5000;');
  return _db;
}

/** 关闭连接（测试与优雅退出用）。 */
export function closeDb() {
  if (_db) {
    try { _db.close(); } catch { /* 已关闭 */ }
    _db = null;
  }
}

/** 丢弃单例，用于测试切换到临时库。 */
export function resetDbHandle() {
  _db = null;
}

/** 文件 SHA-256，写入 sys_init_log.checksum，用于核对脚本版本。 */
export function fileChecksum(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

function logInit(db, row) {
  db.prepare(`INSERT INTO sys_init_log
      (init_type, db_kind, script_name, checksum, result, detail, elapsed_ms, started_at, finished_at)
      VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(row.initType, 'SQLITE', row.scriptName ?? null, row.checksum ?? null,
      row.result, row.detail ?? null, row.elapsedMs ?? null,
      row.startedAt, row.finishedAt ?? null);
}

/** 判断库是否为空（首次启动才灌种子数据）。 */
function isEmptySchema(db) {
  const r = db.prepare(
    `SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name='adv_matter'`
  ).get();
  if (!r || r.c === 0) return true;
  return db.prepare('SELECT COUNT(*) AS c FROM adv_matter').get().c === 0;
}

/**
 * 启动初始化。同步执行，失败即抛出，由调用方决定退出。
 *
 * @param {object} [opt]
 * @param {boolean} [opt.reset]   true = 删库重建并强制灌种子数据
 * @param {boolean} [opt.seed]    true = 即使非空也重灌种子数据
 * @param {boolean} [opt.quiet]   true = 不打印进度
 * @param {string}  [opt.path]    指定库文件（测试用临时库）
 * @returns {{ok:boolean, steps:Array<object>, dbPath:string, elapsedMs:number}}
 */
export function initDatabase(opt = {}) {
  const t0 = Date.now();
  const steps = [];
  const quiet = opt.quiet === true;
  const say = (m) => { if (!quiet) stdoutWrite(m + '\n'); };

  if (opt.reset && existsSync(opt.path ?? DB_PATH)) {
    closeDb();
    rmSync(opt.path ?? DB_PATH, { force: true });
    // WAL 伴随文件也要清掉，否则下次打开会残留旧页
    for (const suffix of ['-wal', '-shm']) {
      rmSync((opt.path ?? DB_PATH) + suffix, { force: true });
    }
    say(`[init] 已删除旧库文件 ${basename(opt.path ?? DB_PATH)}`);
  }

  const db = getDb({ path: opt.path });

  // 步骤 1：连接检查 -------------------------------------------------------
  let started = nowIso();
  const t = Date.now();
  try {
    const one = db.prepare('SELECT 1 AS ok').get();
    if (one.ok !== 1) throw new Error('SELECT 1 未返回 1');
    const ver = db.prepare('SELECT sqlite_version() AS v').get().v;
    steps.push({ initType: 'CONN_CHECK', result: 'SUCCESS', elapsedMs: Date.now() - t,
      detail: `SQLite ${ver}；db=${basename(opt.path ?? DB_PATH)}` });
    say(`[init] 1/5 连接检查通过（SQLite ${ver}）`);
  } catch (e) {
    steps.push({ initType: 'CONN_CHECK', result: 'FAILED', elapsedMs: Date.now() - t, detail: e.message });
    throw e;
  } finally {
    // sys_init_log 可能还不存在（首次建库），因此日志统一在建表之后补写
    steps[steps.length - 1].startedAt = started;
  }

  // 步骤 2：建表 -----------------------------------------------------------
  started = nowIso();
  const t2 = Date.now();
  try {
    db.exec(readFileSync(SCHEMA_SQLITE, 'utf8'));
    const cnt = db.prepare(
      `SELECT
         (SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%') AS tables,
         (SELECT COUNT(*) FROM sqlite_master WHERE type='view')  AS views,
         (SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%') AS indexes`
    ).get();
    steps.push({ initType: 'SCHEMA', scriptName: basename(SCHEMA_SQLITE),
      checksum: fileChecksum(SCHEMA_SQLITE), result: 'SUCCESS', elapsedMs: Date.now() - t2,
      startedAt: started,
      detail: `${cnt.tables} 表 / ${cnt.views} 视图 / ${cnt.indexes} 索引` });
    say(`[init] 2/5 建表完成：${cnt.tables} 表、${cnt.views} 视图、${cnt.indexes} 索引`);
  } catch (e) {
    steps.push({ initType: 'SCHEMA', scriptName: basename(SCHEMA_SQLITE), result: 'FAILED',
      elapsedMs: Date.now() - t2, startedAt: started, detail: e.message });
    flushInitLog(db, steps, quiet);
    throw e;
  }

  // 步骤 3：完整性 ---------------------------------------------------------
  started = nowIso();
  const t3 = Date.now();
  const integ = db.prepare('PRAGMA integrity_check').get().integrity_check;
  const fk = db.prepare('PRAGMA foreign_key_check').all();
  steps.push({ initType: 'INTEGRITY', result: integ === 'ok' && fk.length === 0 ? 'SUCCESS' : 'FAILED',
    elapsedMs: Date.now() - t3, startedAt: started,
    detail: `integrity_check=${integ}；foreign_key_check 违规 ${fk.length} 条` });
  say(`[init] 3/5 完整性：integrity_check=${integ}，外键违规 ${fk.length} 条`);
  if (integ !== 'ok' || fk.length !== 0) {
    flushInitLog(db, steps, quiet);
    throw new Error(`数据库完整性检查未通过：${integ}，外键违规 ${fk.length} 条`);
  }

  // 步骤 4：种子数据 -------------------------------------------------------
  started = nowIso();
  const t4 = Date.now();
  const needSeed = opt.seed === true || isEmptySchema(db);
  if (needSeed) {
    try {
      db.exec('PRAGMA foreign_keys = OFF;');      // 灌数据时按脚本自带的 DELETE 顺序，避免外键顺序问题
      db.exec(readFileSync(SEED_SQLITE, 'utf8'));
      db.exec('PRAGMA foreign_keys = ON;');
      const c = db.prepare('SELECT COUNT(*) AS c FROM adv_matter').get().c;
      steps.push({ initType: 'SEED', scriptName: basename(SEED_SQLITE),
        checksum: fileChecksum(SEED_SQLITE), result: 'SUCCESS', elapsedMs: Date.now() - t4,
        startedAt: started, detail: `adv_matter ${c} 条` });
      say(`[init] 4/5 种子数据装载完成（事项 ${c} 条）`);
    } catch (e) {
      steps.push({ initType: 'SEED', scriptName: basename(SEED_SQLITE), result: 'FAILED',
        elapsedMs: Date.now() - t4, startedAt: started, detail: e.message });
      flushInitLog(db, steps, quiet);
      throw e;
    }
  } else {
    steps.push({ initType: 'SEED', scriptName: basename(SEED_SQLITE), result: 'SKIPPED',
      elapsedMs: Date.now() - t4, startedAt: started, detail: '库中已有数据，跳过（--reset 可强制重灌）' });
    say('[init] 4/5 已有数据，跳过种子装载');
  }

  // 步骤 5：初始化后复检 ---------------------------------------------------
  started = nowIso();
  const t5 = Date.now();
  const fk2 = db.prepare('PRAGMA foreign_key_check').all();
  const anchor = db.prepare(
    `SELECT available_cents FROM v_bud_available WHERE budget_code='BG2026-DEV-TRAVEL'`).get();
  const ok = fk2.length === 0 && anchor && anchor.available_cents >= 0;
  steps.push({ initType: 'INTEGRITY', result: ok ? 'SUCCESS' : 'FAILED',
    elapsedMs: Date.now() - t5, startedAt: started,
    detail: `灌数据后复检：外键违规 ${fk2.length} 条；案例预算可用 ` +
            `${anchor ? anchor.available_cents : 'N/A'} 分` });
  say(`[init] 5/5 复检：外键违规 ${fk2.length} 条，案例预算可用 ${anchor?.available_cents ?? 'N/A'} 分`);
  if (!ok) {
    flushInitLog(db, steps, quiet);
    throw new Error('灌入种子数据后完整性复检未通过');
  }

  flushInitLog(db, steps, quiet);
  return { ok: true, steps, dbPath: opt.path ?? DB_PATH, elapsedMs: Date.now() - t0 };
}

/** 统一补写 sys_init_log（步骤 1 在建表前发生，只能建表后回写）。 */
function flushInitLog(db, steps, quiet) {
  for (const s of steps) {
    if (s.written) continue;
    try {
      logInit(db, { ...s, finishedAt: nowIso() });
      s.written = true;
    } catch (e) {
      if (!quiet) stdoutWrite(`[init] 写入 sys_init_log 失败：${e.message}\n`);
    }
  }
}

/**
 * 健康检查。供 D 的审核编排在调用财务接口前判断「数据可用 / 不可用」。
 * 依据第十四章：数据不可用要单独表达，不能等同于「查无记录」。
 * @returns {{ok:boolean, verdict:string, detail:object}}
 */
export function healthCheck() {
  const started = nowIso();
  if (isFaultDbUnavailable()) {
    return { ok: false, verdict: 'UNDETERMINED',
      detail: { reason: 'C_FAULT_DB_UNAVAILABLE=1 故障注入生效', readAt: started } };
  }
  try {
    const db = getDb();
    const one = db.prepare('SELECT 1 AS ok').get();
    const matters = db.prepare('SELECT COUNT(*) AS c FROM adv_matter').get().c;
    return { ok: one.ok === 1 && matters > 0, verdict: one.ok === 1 && matters > 0 ? 'PASS' : 'UNDETERMINED',
      detail: { matterCount: matters, readAt: started } };
  } catch (e) {
    return { ok: false, verdict: 'UNDETERMINED',
      detail: { reason: e.message, code: e.code ?? null, readAt: started } };
  }
}

/**
 * 财务查询的统一护栏：故障注入或真实异常都转成 DbUnavailableError，
 * 由服务层翻译为 UNDETERMINED，绝不返回「余额为 0」。
 * @template T
 * @param {() => T} fn
 * @param {string} what 用于错误信息，如「备用金余额查询」
 * @returns {T}
 */
export function guarded(fn, what = '财务查询') {
  if (isFaultDbUnavailable()) {
    throw new DbUnavailableError(`${what}：数据库暂不可用（故障注入 C_FAULT_DB_UNAVAILABLE=1）`);
  }
  try {
    return fn();
  } catch (e) {
    if (e instanceof DbUnavailableError) throw e;
    // 业务异常（金额非法、状态非法、并发冲突等）必须原样抛出，
    // 否则会把「申请不合规」误报成「数据库故障」，两者对报销人的含义完全不同。
    if (e && e.isAppError === true) throw e;
    // 剩下的才是 SQL 执行层面的故障
    throw new DbUnavailableError(`${what}失败：${e.message}`, { cause: e.name });
  }
}
