import { randomUUID } from 'node:crypto';
import { getDb } from '../funds/src/db/database.js';
import { withTransaction } from '../funds/src/db/tx.js';
import { employee, fail, hash } from '../daily/src/auth.js';
import * as travel from '../travel/src/service.js';
import { policyDigest } from './policy/rules.js';

export const now = () => new Date().toISOString();
export const transaction = withTransaction;
export function initializeAgent() {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS agent_run (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, created_by TEXT NOT NULL,
      rb_no TEXT, source_version INTEGER, version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL, dossier TEXT NOT NULL, state TEXT NOT NULL DEFAULT '{}',
      report TEXT, policy_digest TEXT NOT NULL, message TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_submission (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES agent_run(id), version INTEGER NOT NULL,
      status TEXT NOT NULL, submitted_at TEXT NOT NULL, reviewed_at TEXT, reviewer TEXT, reason TEXT
    );
    CREATE INDEX IF NOT EXISTS agent_submission_run ON agent_submission(run_id,submitted_at);
    CREATE TABLE IF NOT EXISTS agent_attachment (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES agent_run(id), filename TEXT NOT NULL,
      source_ref TEXT, train_candidate INTEGER NOT NULL DEFAULT 0, mime TEXT NOT NULL, sha256 TEXT NOT NULL, kind TEXT NOT NULL, content BLOB NOT NULL,
      extracted TEXT, confirmed INTEGER NOT NULL DEFAULT 0, fields TEXT NOT NULL DEFAULT '{}',
      UNIQUE(run_id,sha256,kind)
    );
    CREATE TABLE IF NOT EXISTS agent_step (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES agent_run(id), version INTEGER NOT NULL,
      tool TEXT NOT NULL, engine TEXT NOT NULL, result TEXT NOT NULL, elapsed_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL, UNIQUE(run_id,version,tool)
    );
    CREATE TABLE IF NOT EXISTS agent_memory (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL,
      content TEXT NOT NULL, policy_digest TEXT NOT NULL, confirmed_by TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_chat (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, scope TEXT NOT NULL, title TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_chat_owner ON agent_chat(owner,updated_at);
    CREATE TABLE IF NOT EXISTS agent_chat_turn (
      seq INTEGER PRIMARY KEY, thread TEXT NOT NULL REFERENCES agent_chat(id), payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_chat_turn_thread ON agent_chat_turn(thread, seq);
    CREATE TABLE IF NOT EXISTS agent_request (
      owner TEXT NOT NULL, request_key TEXT NOT NULL, payload_hash TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(owner,request_key)
    );
  `);
  const columns=getDb().prepare('PRAGMA table_info(agent_attachment)').all().map(c=>c.name);
  if(!columns.includes('source_ref')) getDb().exec('ALTER TABLE agent_attachment ADD COLUMN source_ref TEXT');
  if(!columns.includes('train_candidate')) getDb().exec('ALTER TABLE agent_attachment ADD COLUMN train_candidate INTEGER NOT NULL DEFAULT 0');
  getDb().prepare("UPDATE agent_run SET status='PAUSED',message='服务已重启，可继续上次任务' WHERE status='RUNNING'").run();
}
export function freshOperator(operator) { return employee(operator.empNo); }
export function rawRun(id) {
  const row = getDb().prepare('SELECT * FROM agent_run WHERE id=?').get(id);
  if (!row) fail('任务不存在', 'NOT_FOUND', 404);
  return row;
}
export function access(operator, id) {
  const op = freshOperator(operator), run = rawRun(id);
  if (run.owner !== op.empNo && !op.canHandleControlled && !(run.rb_no && run.created_by === op.empNo)) fail('无权访问此任务', 'PERMISSION_DENIED', 403);
  if (op.canHandleControlled && run.owner !== op.empNo && !latestSubmission(id)) fail('该任务尚未提交财务', 'PERMISSION_DENIED', 403);
  if (run.rb_no) travel.detail(op, run.rb_no);
  return run;
}
export function attachments(id, content = false) {
  const fields = 'id,run_id,filename,mime,sha256,kind,extracted,confirmed,fields,train_candidate' + (content ? ',content' : '');
  return getDb().prepare(`SELECT ${fields} FROM agent_attachment WHERE run_id=? ORDER BY rowid`).all(id)
    .map(a => ({ ...a, confirmed: !!a.confirmed, fields: JSON.parse(a.fields), extracted: a.extracted ? JSON.parse(a.extracted) : null }));
}
export function getRun(op, id) {
  let run = access(op, id);
  if (run.policy_digest !== policyDigest || (run.rb_no && travel.detail(op, run.rb_no).version !== run.source_version)) {
    getDb().prepare("UPDATE agent_run SET status='STALE',message='单据或制度已变化，请刷新材料后重新预审' WHERE id=? AND status<>'CANCELLED'").run(id);
    run = rawRun(id);
  }
  return { ...run, submission:latestSubmission(id), reviewHistory:submissionHistory(id), dossier: JSON.parse(run.dossier), state: run.status==='STALE'?{}:JSON.parse(run.state),
    report: run.status !== 'STALE' && run.report ? JSON.parse(run.report) : null, attachments: attachments(id),
    steps: getDb().prepare('SELECT * FROM agent_step WHERE run_id=? ORDER BY id').all(id).map(s => ({...s,result:JSON.parse(s.result)})) };
}
export function listRuns(op) {
  const current = freshOperator(op);
  const rows = current.canHandleControlled ? getDb().prepare('SELECT id FROM agent_run WHERE EXISTS (SELECT 1 FROM agent_submission s WHERE s.run_id=agent_run.id) ORDER BY updated_at DESC LIMIT 100').all() :
    getDb().prepare('SELECT id FROM agent_run WHERE owner=? OR created_by=? ORDER BY updated_at DESC LIMIT 100').all(current.empNo,current.empNo);
  return rows.flatMap(r=>{try{return [getRun(current,r.id)];}catch(e){if(e.httpStatus===403||e.httpStatus===404)return [];throw e;}});
}
export function idempotent(op, key, payload, action) {
  if (typeof key !== 'string' || key.length < 8 || key.length > 160) fail('操作缺少有效幂等键');
  return transaction(db => {
    const digest = hash(JSON.stringify(payload));
    const old = db.prepare('SELECT * FROM agent_request WHERE owner=? AND request_key=?').get(op.empNo, key);
    if (old) {
      if (old.payload_hash !== digest) fail('相同幂等键对应不同内容', 'IDEMPOTENCY_CONFLICT', 409);
      return JSON.parse(old.result);
    }
    const result = action();
    db.prepare('INSERT INTO agent_request VALUES (?,?,?,?)').run(op.empNo, key, digest, JSON.stringify(result));
    return result;
  });
}
export function createRun(op, payload) {
  const current = freshOperator(op);
  const linked = payload.rbNo ? travel.detail(current, payload.rbNo) : null;
  const dossier = payload.dossier || {};
  validateDossier(dossier);
  return idempotent(current, payload.idemKey, payload, () => {
    const id = randomUUID(), at = now();
    getDb().prepare(`INSERT INTO agent_run (id,owner,created_by,rb_no,source_version,status,dossier,policy_digest,created_at,updated_at)
      VALUES (?,?,?,?,?,'DRAFT',?,?,?,?)`).run(id, linked?.ownerEmpNo || current.empNo, current.empNo,
        linked?.rbNo || null, linked?.version || null, JSON.stringify(dossier), policyDigest, at, at);
    if(linked) importTravel(current,id,linked,dossier);
    return { id };
  });
}
function importTravel(op,id,linked,previous) {
  const db=getDb();
  const linkedItems=linked.items.filter(item=>item.expenseType!=='ALLOWANCE');
  const sourceMap=new Map();
  db.prepare('DELETE FROM agent_attachment WHERE run_id=? AND source_ref IS NOT NULL').run(id);
  for(const ref of linkedItems.flatMap(item=>item.attachments)) {
    const a=travel.attachment(op,ref.attachmentId);
    const match=db.prepare("SELECT id FROM agent_attachment WHERE run_id=? AND sha256=? AND kind='RECEIPT'").get(id,a.sha256);
    const attachmentId=match?.id||randomUUID();
    if(!match) db.prepare("INSERT INTO agent_attachment(id,run_id,filename,mime,sha256,kind,content,source_ref) VALUES (?,?,?,?,?,'RECEIPT',?,?)")
      .run(attachmentId,id,a.filename,a.mime,a.sha256,a.content,ref.attachmentId);
    sourceMap.set(ref.attachmentId,attachmentId);
  }
  const dossier={...previous,purpose:linked.reason,staffType:previous.staffType||'STAFF',
    fromDate:linked.legs[0]?.legFromDate||linked.plannedFrom||'',toDate:linked.legs.at(-1)?.legToDate||linked.plannedTo||'',expenses:linkedItems.map(item=>({
      type:item.expenseType,amountCents:item.amountAppliedCents,currency:item.currency,
      date:(item.expenseType==='HOTEL'?item.checkinDate:item.occurDate)||'',city:item.hotelCity||'',nights:item.nights,
      transportClass:item.classGrade||'',attachmentId:sourceMap.get(item.attachments[0]?.attachmentId)||''
    }))};
  if(previous.fromDate!==dossier.fromDate || previous.toDate!==dossier.toDate) dossier.days=[];
  db.prepare('UPDATE agent_run SET dossier=?,source_version=? WHERE id=?').run(JSON.stringify(dossier),linked.version,id);
}
export function refreshLinked(op,id,body) {
  return idempotent(op,body.idemKey,{id,version:body.version,action:'refresh'},()=>{
    const run=access(op,id);requireVersion(run,body.version);
    if(!run.rb_no) fail('该预审未关联业务单据');
    importTravel(op,id,travel.detail(op,run.rb_no),JSON.parse(run.dossier));
    invalidate(id);return {id};
  });
}
export function validateDossier(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(value).length > 50000) fail('单据内容无效或过长');
  if (value.expenses && (!Array.isArray(value.expenses) || value.expenses.length > 30)) fail('最多30条费用');
  if (value.days && (!Array.isArray(value.days) || value.days.length > 90)) fail('最多90天行程');
  for(const list of ['expenses','days']) if(value[list]) for(const row of value[list]) {
    if(!row || typeof row!=='object' || Array.isArray(row)) fail('明细须为对象');
    for(const [key,item] of Object.entries(row)) if(!['string','number','boolean'].includes(typeof item) && item!==null) fail('明细字段格式无效');
  }
  for(const field of ['fromDate','toDate','submissionDate','rank','funding','staffType','specialCircumstances']) if(value[field]!==undefined && (typeof value[field]!=='string'||value[field].length>1000)) fail('行程字段格式无效');
  if(value.days && new Set(value.days.map(d=>d.date)).size!==value.days.length) fail('逐日记录日期重复');
  if (value.purpose !== undefined && (typeof value.purpose !== 'string' || value.purpose.length > 1000)) fail('事由须为1000字以内文本');
}
export function requireVersion(run, version) {
  if(run.status==='CANCELLED') fail('已取消任务，请新建任务','CANCELLED',409);
  if (run.status === 'RUNNING') fail('任务运行中，请先取消或等待完成', 'RUN_BUSY', 409);
  if (run.version !== version) fail('任务内容已更新，请刷新', 'VERSION_CONFLICT', 409);
}
export function invalidate(id) {
  getDb().prepare("UPDATE agent_run SET version=version+1,status='DRAFT',state='{}',report=NULL,message=NULL,policy_digest=?,updated_at=? WHERE id=?")
    .run(policyDigest,now(),id);
}

export function submissionHistory(id) {
  return getDb().prepare('SELECT * FROM agent_submission WHERE run_id=? ORDER BY rowid').all(id);
}
export function latestSubmission(id) { return submissionHistory(id).at(-1) || null; }
export function requireEditable(op, run) {
  if (freshOperator(op).canHandleControlled || run.owner !== op.empNo) fail('仅填报人可以修改报销材料', 'PERMISSION_DENIED', 403);
  if (['PENDING','APPROVED'].includes(latestSubmission(run.id)?.status)) fail('已提交的报销不能修改或取消', 'SUBMISSION_LOCKED', 409);
}
