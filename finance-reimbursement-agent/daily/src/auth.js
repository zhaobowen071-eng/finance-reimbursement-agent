import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { getDb } from '../../funds/src/db/database.js';
import { resolveOperator } from '../../funds/src/service/common.js';

export function fail(message, code = 'INVALID_INPUT', status = 400, detail = null) {
  throw Object.assign(new Error(message), { isAppError: true, code, httpStatus: status, detail });
}
export const hash = s => createHash('sha256').update(s).digest('hex');
export function employee(empNo) {
  const op = resolveOperator(empNo);
  if (op.empStatus !== 'ACTIVE') fail('账号已停用或离职，不能登录办理', 'ACCOUNT_INACTIVE', 403);
  return op;
}
export function login(empNo, password) {
  const db = getDb();
  const e = db.prepare(`SELECT e.emp_no,c.* FROM sys_employee e JOIN a_credential c USING(emp_id) WHERE e.emp_no=?`).get(String(empNo ?? '').trim());
  if (!e || typeof password !== 'string' || password.length > 200 ||
      !timingSafeEqual(scryptSync(password, e.salt, 32), Buffer.from(e.password_hash, 'hex'))) {
    fail('工号或密码不正确', 'LOGIN_FAILED', 401);
  }
  const user = employee(e.emp_no);
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 2 * 3600000).toISOString();
  db.prepare('DELETE FROM a_session WHERE expires_at <= ?').run(new Date().toISOString());
  db.prepare('INSERT INTO a_session VALUES (?,?,?)').run(hash(token), user.empId, expiresAt);
  return { token, user, expiresAt };
}
export function verify(token) {
  if (!token || typeof token !== 'string') fail('请先登录', 'LOGIN_REQUIRED', 401);
  const e = getDb().prepare(`SELECT e.emp_no FROM a_session s JOIN sys_employee e USING(emp_id)
    WHERE s.token_hash=? AND s.expires_at>?`).get(hash(token), new Date().toISOString());
  if (!e) fail('登录已过期，请重新登录', 'SESSION_EXPIRED', 401);
  return employee(e.emp_no);
}
export function requestToken(req) {
  const cookie = String(req.headers.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith('ac_session='));
  return req.headers['x-auth-token'] || (cookie ? cookie.slice(11) : null);
}
export function logout(token) {
  if (token) getDb().prepare('DELETE FROM a_session WHERE token_hash=?').run(hash(token));
}
export function finance(op) {
  if (!op.canHandleControlled) fail('此操作需要财务处理权限', 'PERMISSION_DENIED', 403);
}
