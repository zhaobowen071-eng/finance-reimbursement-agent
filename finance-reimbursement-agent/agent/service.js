import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { getDb } from '../funds/src/db/database.js';
import { fail, hash, finance } from '../daily/src/auth.js';
import { getRun, listRuns, access, createRun, refreshLinked, validateDossier, requireVersion, invalidate, idempotent, transaction, now, attachments, freshOperator, latestSubmission, requireEditable } from './store.js';
import { startRun, currentCalculation, cloudEnabled } from './runner.js';
import { policy, policyDigest } from './policy/rules.js';
import { modelStatus } from './model/client.js';

import { handleKnowledge } from './knowledge-chat.js';

const kinds = ['RECEIPT','APPROVAL','MEETING','LODGING_PROOF','PAYMENT','OTHER'];
export function exportReport(op,id) {
  const run=getRun(op,id);
  if (run.status!=='COMPLETE' || !run.report) fail('当前任务尚未完成有效预审','REPORT_NOT_READY',409);
  const r=run.report, money=x=>(x/100).toFixed(2)+'元';
  return ['# 差旅预审报告', '',`任务 ${run.id}`,`出差事由 ${run.dossier.purpose}`,
    `预审结果 ${r.verdict}`,`申请费用 ${money(r.requestedCents)}`,`伙食补助测算 ${money(r.mealCents)}`,
    `公杂费测算 ${money(r.incidentalsCents)}`,`制度 ${policy.title}`,policy.currentValidity,'',
    ...(run.dossier.synthetic?['**测试样本 · 仅供软件演示**','']:[]),
    `本机预审测算合计 ${money(r.estimatedTotalCents)}，不作为可付金额`,
    ...r.calculations.filter(c=>c.type==='HOTEL').map(c=>`- 第${c.expenseIndex+1}笔住宿 ${money(c.amountCents)}，对应晚数限额 ${money(c.limitCents)}。${c.nightly.map(n=>`[${n.date} · 附件2第${n.page}页](${n.url})`).join('、')}`),
    ...r.calculations.filter(c=>c.type==='ALLOWANCE').map(c=>`- ${c.date} ${c.city}：伙食 ${money(c.mealCents)}，公杂 ${money(c.incidentalsCents)}`),
    ...r.manual.map(x=>'- 待复核 '+x.message),...r.violations.map(x=>'- 待修正 '+x.message),
    ...(r.cloudHintStatus?['- 云端辅助：'+r.cloudHintStatus+(r.cloudHint?'，'+r.cloudHint:'')]:[]),
    ...r.duplicates.map(x=>'- 重复风险 '+x.kind),'','## 材料清单','',
    ...run.attachments.map(a=>`- ${a.filename}（${a.confirmed?'已核对':'待核对'}） SHA-256 ${a.sha256}`),'',
    '## 制度依据','',...r.citations.map(c=>`- ${c.id}，第${c.page}页。${c.text} [原文](${c.url})`),'',
    ...(r.policyEvidence?.hits?.length?['## 本次知识库检索','',r.policyEvidence.query,...r.policyEvidence.hits.map(h=>`- ${h.id} · ${h.section}。 ${h.text} [来源](${h.source})`),'']:[]),
    '## 执行记录','',...run.steps.filter(s=>s.version===run.version).map(s=>`- ${s.tool}，${s.engine}，${s.elapsed_ms}ms`),
    '',r.scope,''].join('\n');
}
export async function handleAgentRoute(path,method,body,op) {
  if (path==='/api/agent/knowledge' || path.startsWith('/api/agent/knowledge/')) return handleKnowledge(path,method,body,op);
  if (path==='/api/agent/status' && method==='GET') return {policy,model:modelStatus(),cloudEnabled:cloudEnabled(),connection:'本机试用账号与台账，学校正式系统未连接'};
  if (method==='POST' && ['/api/agent/sample','/api/agent/runs'].includes(path) && freshOperator(op).canHandleControlled) fail('财务账号只办理审批', 'PERMISSION_DENIED', 403);
  if(path==='/api/agent/sample' && method==='POST') {const result=createSample(op,body);return getRun(op,result.id);}
  if (path==='/api/agent/runs' && method==='GET') return listRuns(op);
  if (path==='/api/agent/runs' && method==='POST') {const r=createRun(op,body);return getRun(op,r.id);}
  if (path==='/api/agent/memories' && method==='GET')
    return getDb().prepare('SELECT * FROM agent_memory WHERE owner=? ORDER BY created_at DESC').all(op.empNo);
  if (path==='/api/agent/memories' && method==='POST') {
    if (!body.confirmed || !['PREFERENCE','CASE'].includes(body.kind)) fail('记忆须由本人确认');
    if (typeof body.label!=='string' || !body.label.trim() || body.label.length>100 || typeof body.content!=='string' || !body.content.trim() || body.content.length>3000) fail('请填写有效记忆内容');
    const result=idempotent(op,body.idemKey,body,()=>{
      const id=randomUUID();getDb().prepare('INSERT INTO agent_memory VALUES (?,?,?,?,?,?,?,?)')
        .run(id,op.empNo,body.kind,body.label,body.content,policyDigest,op.empNo,now());return {id};
    });return result;
  }
  const memory=path.match(/^\/api\/agent\/memories\/([^/]+)$/);
  if (memory && ['PUT','DELETE'].includes(method)) {
    const id=memory[1],row=getDb().prepare('SELECT * FROM agent_memory WHERE id=? AND owner=?').get(id,op.empNo);
    if (!row) fail('记忆不存在','NOT_FOUND',404);
    if (method==='DELETE') getDb().prepare('DELETE FROM agent_memory WHERE id=? AND owner=?').run(id,op.empNo);
    else {
      if (typeof body.content!=='string' || !body.content.trim() || body.content.length>3000) fail('记忆内容无效');
      getDb().prepare('UPDATE agent_memory SET content=?,confirmed_by=? WHERE id=? AND owner=?').run(body.content,op.empNo,id,op.empNo);
    }
    return {ok:true};
  }
  const match=path.match(/^\/api\/agent\/runs\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?$/);
  if (!match) fail('Agent接口不存在','NOT_FOUND',404);
  const [,id,action,attachmentId]=match;
  const run=access(op,id);
  if (!action && method==='GET') return getRun(op,id);
  if (action==='preview' && method==='GET') return currentCalculation(op,id);
  if (action==='export' && method==='GET') return {filename:'差旅预审-'+id+'.md',content:exportReport(op,id)};
  if (action==='attachments' && attachmentId && method==='GET') {
    const a=attachments(id,true).find(a=>a.id===attachmentId);
    if (!a) fail('附件不存在','NOT_FOUND',404);
    return {filename:a.filename,mime:a.mime,content:Buffer.from(a.content).toString('base64')};
  }
  if (action==='submit' && method==='POST') {
    idempotent(op,body.idemKey,{id,action,version:body.version},()=>{
      const current=access(op,id);requireEditable(op,current);requireVersion(current,body.version);
      const view=getRun(op,id), d=view.dossier;
      if (view.status!=='COMPLETE' || !view.report) fail('请先完成有效预审，再提交财务', 'REPORT_NOT_READY', 409);
      if (!d.purpose?.trim() || !d.fromDate || !d.toDate || !d.expenses?.length || d.expenses.some(e=>!Number.isSafeInteger(e.amountCents)||e.amountCents<=0)) fail('请完整填写事由、日期和有效费用');
      getDb().prepare("INSERT INTO agent_submission(id,run_id,version,status,submitted_at) VALUES (?,?,?,'PENDING',?)").run(randomUUID(),id,current.version,now());
      getDb().prepare('UPDATE agent_run SET updated_at=? WHERE id=?').run(now(),id);
      return {id};
    });return getRun(op,id);
  }
  if (['approve','reject'].includes(action) && method==='POST') {
    finance(freshOperator(op));
    if (run.owner===op.empNo) fail('不能审批本人报销', 'PERMISSION_DENIED', 403);
    if (typeof body.reason!=='string' || !body.reason.trim() || body.reason.length>1000) fail('请填写1至1000字的审批理由');
    idempotent(op,body.idemKey,{id,action,submissionId:body.submissionId,version:body.version,reason:body.reason},()=>{
      const view=getRun(op,id);
      if(view.status!=='COMPLETE' || !view.report) fail('预审结果已失效，请刷新核对', 'REPORT_NOT_READY', 409);
      const current=access(op,id), submission=latestSubmission(id);
      if (!submission || submission.id!==body.submissionId || submission.status!=='PENDING' || current.version!==body.version || submission.version!==current.version) fail('审批状态已变化，请刷新', 'REVIEW_CONFLICT', 409);
      getDb().prepare('UPDATE agent_submission SET status=?,reviewed_at=?,reviewer=?,reason=? WHERE id=?').run(action==='approve'?'APPROVED':'REJECTED',now(),op.empNo,body.reason.trim(),submission.id);
      getDb().prepare('UPDATE agent_run SET updated_at=? WHERE id=?').run(now(),id);
      return {id};
    });return getRun(op,id);
  }
  if (!['GET','HEAD'].includes(method)) requireEditable(op,run);
  if (action==='cancel' && method==='POST') {
    getDb().prepare("UPDATE agent_run SET status='CANCELLED',message='已取消',updated_at=? WHERE id=?").run(now(),id);
    return getRun(op,id);
  }
  if (action==='refresh' && method==='POST') {refreshLinked(op,id,body);return getRun(op,id);}
  if (action==='resume' && method==='POST') return startRun(op,id,body.version);
  if (!action && method==='PUT') {
    validateDossier(body.dossier);
    idempotent(op,body.idemKey,{id,...body},()=>{
      requireVersion(access(op,id),body.version);
      if(run.rb_no && getRun(op,id).status==='STALE') fail('关联业务单据已变更，请刷新关联单据','STALE',409);
      if(JSON.stringify(body.dossier)===run.dossier && run.policy_digest===policyDigest) return {id};
      getDb().prepare('UPDATE agent_run SET dossier=? WHERE id=?').run(JSON.stringify(body.dossier),id);
      invalidate(id);return {id};
    });return getRun(op,id);
  }
  if (action==='attachments' && method==='POST') {
    if (!kinds.includes(body.kind) || !['image/png','image/jpeg','application/pdf','text/plain'].includes(body.mime)) fail('附件类型不支持');
    if (typeof body.filename!=='string' || !body.filename.trim() || body.filename.length>180) fail('文件名无效');
    if (typeof body.content!=='string' || body.content.length>11*1024*1024) fail('文件最大8MB');
    const bytes=Buffer.from(body.content,'base64');
    if (!bytes.length || bytes.length>8*1024*1024) fail('文件为空或超过8MB');
    const signature={ 'image/png':'89504e470d0a1a0a','image/jpeg':'ffd8ff','application/pdf':'255044462d' }[body.mime];
    if(signature && !bytes.subarray(0,8).toString('hex').startsWith(signature)) fail('文件内容与所选格式不符');

    idempotent(op,body.idemKey,{id,version:body.version,filename:body.filename,mime:body.mime,kind:body.kind,digest:hash(bytes)},()=>{
      requireVersion(access(op,id),body.version);
      const old=getDb().prepare('SELECT id FROM agent_attachment WHERE run_id=? AND sha256=? AND kind=?').get(id,hash(bytes),body.kind);
      if (old) return {id:old.id};
      if(attachments(id).length>=30) fail('每任务最多30份材料');
      const aid=randomUUID();getDb().prepare('INSERT INTO agent_attachment(id,run_id,filename,mime,sha256,kind,content) VALUES (?,?,?,?,?,?,?)')
        .run(aid,id,body.filename,body.mime,hash(bytes),body.kind,bytes);invalidate(id);return {id:aid};
    });return getRun(op,id);
  }
  if (action==='confirm' && attachmentId && method==='POST') {
    const a=attachments(id).find(a=>a.id===attachmentId);
    if (!a) fail('附件不存在','NOT_FOUND',404);
    const f=body.fields || {};
    if (typeof f!=='object' || Array.isArray(f)) fail('识别字段格式无效');
    const fields={};
    for (const key of ['invoiceNo','merchant','date','currency','buyer']) {
      if (f[key]!==undefined && typeof f[key]!=='string') fail('识别字段须为文本');
      if (f[key]) fields[key]=f[key].slice(0,200);
    }
    if (f.amountCents!==undefined && f.amountCents!==null) {
      if (!Number.isSafeInteger(f.amountCents) || f.amountCents<0) fail('票面金额须为非负整数分');
      fields.amountCents=f.amountCents;
    }
    const trainCandidate=body.trainCandidate===true;
    if(trainCandidate && (op.empNo!==run.owner || a.kind!=='RECEIPT' || !a.extracted?.text || !fields.invoiceNo || !fields.merchant || !fields.date || !fields.currency || fields.amountCents==null))
      fail('加入本机训练须由本人核对票据字段，且原件已识别');
    idempotent(op,body.idemKey,{id,version:body.version,attachmentId,fields,trainCandidate},()=>{
      requireVersion(access(op,id),body.version);
      getDb().prepare('UPDATE agent_attachment SET fields=?,confirmed=1,train_candidate=? WHERE id=? AND run_id=?').run(JSON.stringify(fields),Number(trainCandidate),attachmentId,id);
      invalidate(id);return {id};
    });return getRun(op,id);
  }
  if (action==='attachments' && attachmentId && method==='DELETE') {
    requireVersion(run,body.version);
    transaction(db=>{
      db.prepare('DELETE FROM agent_attachment WHERE id=? AND run_id=?').run(attachmentId,id);invalidate(id);
    });return getRun(op,id);
  }
  fail('接口方法不支持','METHOD_NOT_ALLOWED',405);
}

function createSample(op,body) {
  return idempotent(op,body.idemKey,{sample:true},()=>{
    const manifest=JSON.parse(readFileSync(new URL('./samples/manifest.json',import.meta.url)));
    const dossier={purpose:'测试样本：北京教学交流',staffType:'STAFF',rank:'OTHER',funding:'GENERAL',fromDate:'2026-11-10',toDate:'2026-11-11',meeting:true,campusTransfer:false,specialCircumstances:'',synthetic:true,
      days:['2026-11-10','2026-11-11'].map(date=>({date,city:'北京',unitVehicle:false,providedMeals:false,providedLodging:false})),expenses:[]};
    // All inserts share the outer transaction; sample creation does not imply human confirmation.
    const id=randomUUID(),at=now();
    getDb().prepare("INSERT INTO agent_run (id,owner,created_by,status,dossier,policy_digest,created_at,updated_at) VALUES (?,?,?,'DRAFT',?,?,?,?)")
      .run(id,op.empNo,op.empNo,JSON.stringify(dossier),policyDigest,at,at);
    for(const [i,a] of manifest.entries()) {
      const aid=randomUUID(), bytes=readFileSync(new URL('./samples/'+a.filename,import.meta.url));
      getDb().prepare('INSERT INTO agent_attachment(id,run_id,filename,mime,sha256,kind,content,fields) VALUES (?,?,?,?,?,?,?,?)')
        .run(aid,id,a.filename,'image/png',hash(bytes),a.kind,bytes,JSON.stringify({...a.fields,...(i===1?{buyer:policy.organization}:{})}));
      if(a.kind==='RECEIPT') dossier.expenses.push({type:i===0?'TRANSPORT':'HOTEL',amountCents:a.fields.amountCents,currency:'CNY',date:a.fields.date,city:'北京',nights:1,transportClass:'高铁二等座',attachmentId:aid});
    }
    const payment=Buffer.from('测试样本，非真实付款凭据。测试公务卡支付：交通590元，住宿450元。2026-11-10。');
    getDb().prepare('INSERT INTO agent_attachment(id,run_id,filename,mime,sha256,kind,content) VALUES (?,?,?,?,?,?,?)')
      .run(randomUUID(),id,'支付凭据_测试样本.txt','text/plain',hash(payment),'PAYMENT',payment);
    getDb().prepare('UPDATE agent_run SET dossier=? WHERE id=?').run(JSON.stringify(dossier),id);
    return {id};
  });
}
