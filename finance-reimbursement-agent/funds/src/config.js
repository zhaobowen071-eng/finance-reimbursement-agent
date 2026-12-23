// config.js · 模块C 运行配置
// 责任人 C   版本 V1.0   日期 2026-10-18
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

const PROC = typeof process !== 'undefined' ? process : undefined;
const ENV = (PROC && PROC.env) ? PROC.env : {};
const ARGV = (PROC && PROC.argv) ? PROC.argv.slice(2) : [];

/** 安全读取环境变量。 */
export function env(name, fallback = undefined) {
  const v = ENV[name];
  return v === undefined || v === '' ? fallback : v;
}

/** 命令行参数（不含 node 与脚本路径）。 */
export function argv() {
  return [...ARGV];
}

/** 没有 process.stdout 时使用 console.log。 */
export function stdoutWrite(text) {
  if (PROC && PROC.stdout && typeof PROC.stdout.write === 'function') PROC.stdout.write(text);
  else console.log(String(text).replace(/\n$/, ''));
}

/** 没有 process.exit 时交由调用方处理。 */
export function exit(code) {
  if (PROC && typeof PROC.exit === 'function') PROC.exit(code);
  throw new Error(`exit(${code})`);
}

/** 注册退出钩子（SIGINT/SIGTERM）；不可用时静默跳过。 */
export function onShutdown(fn) {
  if (PROC && typeof PROC.on === 'function') {
    PROC.on('SIGINT', fn);
    PROC.on('SIGTERM', fn);
  }
}

const HERE = dirname(fileURLToPath(import.meta.url));

/** funds 根目录。 */
export const PROJECT_ROOT = resolve(HERE, '..');

/** 数据库文件目录与路径。 */
export const DATA_DIR = env('C_DATA_DIR')
  ? resolve(env('C_DATA_DIR'))
  : join(PROJECT_ROOT, '..', 'data'); // A/C联调版：两模块共用项目根目录data
mkdirSync(DATA_DIR, { recursive: true });

export const DB_PATH = env('C_DB_PATH')
  ? resolve(env('C_DB_PATH'))
  : join(DATA_DIR, 'finance_c.sqlite');

/** SQL 脚本目录。 */
export const DB_SCRIPT_DIR = join(PROJECT_ROOT, 'db');
export const SCHEMA_SQLITE = join(DB_SCRIPT_DIR, 'schema.sqlite.sql');
export const SEED_SQLITE = join(DB_SCRIPT_DIR, 'seed.sqlite.sql');

/** 静态页面目录（P09~P12）。 */
export const PUBLIC_DIR = join(PROJECT_ROOT, 'public');

/** HTTP 端口。 */
export const HTTP_PORT = Number(env('C_PORT', 8420));
export const HTTP_HOST = env('C_HOST', '127.0.0.1');

/**
 * 故障注入开关：模拟「数据库暂不可用」。
 * 依据第十四章：数据库超时不等于无备用金，必须返回 UNDETERMINED，
 * 不能把故障当成申请违规。测试组 T-DB-07 用它验证这一行为。
 * 取值：0 关闭（默认）；1 所有财务查询抛 DB_UNAVAILABLE。
 */
export const FAULT_DB_UNAVAILABLE = env('C_FAULT_DB_UNAVAILABLE', '0') === '1';

/**
 * 故障注入的运行时开关。
 * 常量 FAULT_DB_UNAVAILABLE 只表示「启动时的值」；测试需要在同一进程内
 * 反复开关来验证 T-DB-07（数据库不可用 → UNDETERMINED，而不是「无备用金」），
 * 因此再提供一对读写函数，database.js 每次查询都实时读取。
 */
let _faultDb = FAULT_DB_UNAVAILABLE;
export function isFaultDbUnavailable() {
  return _faultDb;
}
export function setFaultDbUnavailable(on) {
  _faultDb = on === true || on === '1' || on === 1;
  return _faultDb;
}

/**
 * 分页默认值。课程要求「列表每页至少10条且至少两页」，
 * 因此默认每页 10 条，且不允许小于 10（防止有人把 pageSize 调成 1 冒充多页）。
 */
export const PAGE_SIZE_DEFAULT = 10;
export const PAGE_SIZE_MIN = 10;
export const PAGE_SIZE_MAX = 100;

/** 统一时区口径：全部使用 UTC ISO-8601。 */
export function nowIso() {
  return new Date().toISOString();
}

/** 今天（UTC）的 YYYY-MM-DD。 */
export function todayUtc() {
  return nowIso().slice(0, 10);
}

/**
 * 当前登录账号（原型简化）。
 * 说明：真实实现里发起人必须来自登录会话（规则 ID01），页面不得改写。
 * 原型阶段由请求头 X-Emp-No 指定，服务层仍然按 emp_no 去 sys_employee
 * 查唯一记录，查不到就拒绝——即「页面传入的人员不代替权限校验」。
 * A 模块的访问控制接入后，这一处改为从会话/JWT 取值，接口签名不变。
 */
export const DEFAULT_OPERATOR_EMP_NO = env('C_OPERATOR');

/** 金额精度口径，供文档与页面统一引用。 */
export const MONEY = Object.freeze({
  unit: '分',
  columnSuffix: '_cents',
  decimals: 2,
  storage: 'INTEGER（SQLite）/ BIGINT（MySQL）',
  forbidden: 'REAL / FLOAT / DOUBLE / 以元为单位的浮点运算',
});
