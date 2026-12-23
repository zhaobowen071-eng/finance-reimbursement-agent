import { readFileSync } from 'node:fs';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { searchKnowledge } from './knowledge/index.js';
import { getDb } from '../funds/src/db/database.js';
import { fail } from '../daily/src/auth.js';
import { getConfig, isLlmReady, chatText, extractInvoiceFromImage } from '../review/src/llm.js';
import { access, getRun, rawRun, attachments, now, transaction, requireVersion, requireEditable } from './store.js';
import { policy, policyDigest, evaluate, validDate } from './policy/rules.js';
import { systemPrompt, decisionInput, validateDecision } from './decision.js';
import { chooseTool, parseModelJSON } from './model/client.js';
import { recognize, extractFields } from './ocr/parse.js';

const running = new Map();
const conflictPrompt=readFileSync(new URL('./prompts/矛盾复核-v1.md',import.meta.url),'utf8').trimEnd();
export function cloudEnabled() { return process.env.AGENT_CLOUD === 'true' && isLlmReady(); }
// 从已保存的任务中提取规划所需状态，供工具选择使用。
export function stateFor(run) {
  const state = JSON.parse(run.state);
  return { documentRead:!!state.documentRead, attachmentsParsed:!!state.attachmentsParsed,
    policyLoaded:!!state.policyLoaded, memoryChecked:!!state.memoryChecked, duplicatesChecked:!!state.duplicatesChecked,
    rulesCalculated:!!state.rulesCalculated, missingCount:state.calculation?.missing.length || 0,
    manualCount:state.calculation?.manual.length || 0,
    attachmentCount:attachments(run.id).length, expenseCount:JSON.parse(run.dossier).expenses?.length || 0 };
}
export function currentCalculation(op, id) {
  const run = getRun(op,id);
  return evaluate(run.dossier, run.attachments);
}
function duplicatesFor(id) {
  const run = rawRun(id), seen = new Set(), duplicates = [];
  for (const attachment of attachments(id)) {
    if (attachment.kind !== 'RECEIPT') continue;
    const no = String(attachment.fields.invoiceNo || '').replace(/\s/g,'').toUpperCase();
    const identity = no ? no + ':' + (attachment.fields.currency || '') : attachment.sha256;
    if (seen.has(identity)) duplicates.push({attachmentId:attachment.id,kind:'本单重复'});
    seen.add(identity);
    const peers = getDb().prepare(`SELECT a.fields,a.sha256 FROM agent_attachment a JOIN agent_run r ON r.id=a.run_id
      WHERE r.id<>? AND r.status<>'CANCELLED' AND a.kind='RECEIPT'`).all(id);
    if (peers.some(p => p.sha256 === attachment.sha256 || (no && String(JSON.parse(p.fields).invoiceNo || '').replace(/\s/g,'').toUpperCase()===no)))
      duplicates.push({attachmentId:attachment.id,kind:'系统其他任务存在相同票据，须财务核对（不展示他人信息）'});
    const legacy = getDb().prepare(`SELECT 1 FROM a_attachment a JOIN biz_expense_item i USING(item_no)
      JOIN biz_reimburse r USING(rb_no) WHERE a.sha256=? AND r.rb_no<>? AND r.rb_status IN ('SUBMITTED','APPROVED','PART_EXECUTED','EXECUTED','SETTLED') LIMIT 1`).get(attachment.sha256,run.rb_no || '');
    if (legacy) duplicates.push({attachmentId:attachment.id,kind:'已有业务单据存在相同材料，须财务核对'});
  }
  return duplicates;
}
function travelTopics(dossier) {
  const topics = [];
  const days = dossier.days || [], expenses = dossier.expenses || [];
  if (days.some(day => day.unitVehicle)) topics.push('单位安排车辆 公杂费');
  if (days.some(day => day.providedMeals || day.providedLodging) || dossier.meeting) topics.push('会议培训 供餐供宿');
  if (expenses.some(item => item.type === 'HOTEL')) topics.push('住宿费限额 住宿发票');
  if (expenses.some(item => item.type === 'TRANSPORT')) topics.push('城市间交通费 乘坐等级');
  if (dossier.funding === 'RESEARCH') topics.push('科研经费');
  if (dossier.fromDate && dossier.fromDate === dossier.toDate) topics.push('当天往返');
  return topics.length ? topics.join(' ') : '公务出差审批单 伙食补助费 公杂费';
}
function retrievePolicy(dossier, query) {
  return searchKnowledge({scope:'school', query:query || travelTopics(dossier), limit:4,
    date:validDate(dossier.fromDate) ? dossier.fromDate : undefined});
}
// 模型只提出工具动作；实际识别、检索和计算由服务端执行。
async function executeTool(op, run, action, state, session) {
  access(op,run.id);
  const dossier = JSON.parse(run.dossier);
  switch (action.tool) {
    case 'read_document':
      return { state:{documentRead:true}, result:{purpose:dossier.purpose || '',expenseCount:dossier.expenses?.length || 0,version:run.version} };
    case 'search_policy': {
      const policyEvidence = await retrievePolicy(dossier, action.args.query?.trim());
      return {state:{policyLoaded:true,policyEvidence},result:{policyId:policy.id,validity:policy.currentValidity,...policyEvidence}};
    }
    case 'recall_cases': {
      const cases = op.empNo === run.owner ? getDb().prepare('SELECT id,kind FROM agent_memory WHERE owner=? AND policy_digest=? ORDER BY created_at DESC LIMIT 5').all(run.owner,policyDigest) : [];
      return {state:{memoryChecked:true,memoryIds:cases.map(c=>c.id)},result:{count:cases.length,kinds:cases.map(c=>c.kind)}};
    }
    case 'parse_attachments': {
      const parsed = [], writes = [];
      for (const attachment of attachments(run.id,true)) {
        if (attachment.extracted) { parsed.push({id:attachment.id,engine:attachment.extracted.engine,error:attachment.extracted.error || attachment.extracted.fieldError || null,cached:true}); continue; }
        let extraction, fields = attachment.fields;
        try {
          extraction = await recognize(Buffer.from(attachment.content),attachment.mime);
          if (attachment.kind === 'RECEIPT' && !attachment.confirmed && extraction.text.trim()) {
            try { fields = await extractFields(extraction.text); } catch (error) { extraction.fieldError=error.message; }
          }
          if (!extraction.text.trim()) throw new Error('未识别到可读文字');
        } catch (error) {
          extraction = {engine:'识别未完成',text:'',error:error.message};
          if (session.cloudCalls === 0 && cloudEnabled() && getConfig().visionModel) {
            session.cloudCalls++;
            session.cloudReason='本机附件识别失败';
            try {
              const cloud = await extractInvoiceFromImage({buffer:Buffer.from(attachment.content),mime:attachment.mime});
              if (cloud) {fields=cloud;extraction={engine:'云端辅助',text:'',note:'请对照票据原件确认云端字段'};}
              else extraction.cloudError='视觉服务未返回可用字段';
            } catch (cloudError) { extraction.cloudError=cloudError.message; }
          }
        }
        writes.push({id:attachment.id,extraction,fields});
        parsed.push({id:attachment.id,engine:extraction.engine,error:extraction.error || extraction.fieldError || null,cloudError:extraction.cloudError||null});
      }
      return {state:{attachmentsParsed:true,unreadableAttachments:parsed.filter(a=>a.error).length},result:{attachments:parsed},writes};
    }
    case 'check_duplicates': {
      const duplicates = duplicatesFor(run.id);
      return {state:{duplicatesChecked:true,duplicates},result:{duplicates}};
    }
    case 'calculate_rules': {
      const calculation = evaluate(dossier,attachments(run.id));
      const conflicts=[...calculation.manual,...calculation.violations].map(x=>x.code).filter(c=>['FACE_AMOUNT','RECEIPT_CURRENCY','RECEIPT_DATE'].includes(c));
      if(conflicts.length && !session.cloudCalls && cloudEnabled() && getConfig().textModel) {
        session.cloudCalls++;
        session.cloudReason='票面字段冲突，请求核对建议';
        const hint=await chatText({system:conflictPrompt,user:JSON.stringify([...new Set(conflicts)])});
        calculation.cloudHint=hint?.slice(0,120)||null;
        calculation.cloudHintStatus=hint?'已返回核对建议':'服务未返回建议，保留本地结论';
      }
      return {state:{rulesCalculated:true,calculation},result:calculation};
    }
    case 'request_materials':
      return {state:{},result:{missing:state.calculation.missing},status:'WAITING_INPUT'};
    case 'finish_report': {
      const calculation = evaluate(dossier,attachments(run.id));
      const duplicates = duplicatesFor(run.id);
      if (calculation.missing.length) throw new Error('材料已变化，需重新计算');
      // Pre-upgrade paused tasks can already have a committed policy step without search hits.
      const policyEvidence = state.policyEvidence || await retrievePolicy(dossier);
      if (!policyEvidence.hits.length) calculation.manual.push({code:'POLICY_EVIDENCE',
        message:'未检索到适用日期的相关条款，请人工核对制度依据',clauseIds:[]});
      const verdict = (duplicates.length || calculation.manual.length) && calculation.verdict==='READY_FOR_REVIEW' ? 'MANUAL_REVIEW' : calculation.verdict;
      const report = {...calculation,policyEvidence,cloudHint:state.calculation.cloudHint,cloudHintStatus:state.calculation.cloudHintStatus,verdict,duplicates,createdAt:now(),documentVersion:run.version,
        model:session.engine,cloudCalls:(state.cloudCalls||0)+session.cloudCalls-session.committedCloudCalls,scope:'本地预审；票据真实性、审批签章及制度现行有效性须由学校确认，正式审批及付款按学校流程办理'};
      return {state:{},result:report,report,status:'COMPLETE'};
    }
    default: throw new Error('工具不受支持');
  }
}

const graphState = Annotation.Root({
  attempts:Annotation(), selected:Annotation(), started:Annotation(), done:Annotation()
});

// 汇总当前业务、制度证据和本人记忆，构成下一轮模型上下文。
function decisionSummary(op, run, state) {
  const dossier=JSON.parse(run.dossier);
  const memory=op.empNo===run.owner && state.memoryIds?.length ? getDb().prepare(
    'SELECT label,content FROM agent_memory WHERE owner=? AND policy_digest=? ORDER BY created_at DESC LIMIT 5'
  ).all(op.empNo,policyDigest).map(m=>({label:m.label,content:m.content.slice(0,250)})) : [];
  return {purpose:dossier.purpose,topics:travelTopics(dossier),
    unreadableAttachments:state.unreadableAttachments,
    policyEvidence:state.policyEvidence?.hits.map(h=>({id:h.id,section:h.section,text:h.text.slice(0,180)})),
    findings:state.calculation?.missing.map(x=>x.code)||[],manual:state.calculation?.manual.map(x=>x.code)||[],
    duplicateCount:state.duplicates?.length||0,memory};
}

export async function runLoop(op, id, choose = chooseTool) {
  const expectedVersion=access(op,id).version;
  const session={cloudCalls:0,committedCloudCalls:0,engine:'local'};

  // SQLite checkpoints the domain state, attachments and tool result together. On restart
  // planning reads that checkpoint and offers only tools that still have work to do.
  function activeRun() {
    const run=access(op,id);
    if (run.status !== 'RUNNING' || run.version !== expectedVersion || getRun(op,id).status==='STALE') return null;
    return run;
  }
  // 规划节点：读取最新状态、选择工具并校验模型动作。
  async function plan({attempts}) {
    const current=activeRun();
    if (!current) return {done:true};
    if (attempts>=12) throw new Error('已达到单次12步上限，请查看执行记录后继续');
    const started=Date.now(), flags=stateFor(current);
    const summary=decisionSummary(op,current,JSON.parse(current.state));
    let selected;
    session.engine='local';
    for (const retry of [false,true]) {
      try {
        selected=await choose(flags,summary,retry);
        validateDecision(selected.decision,flags);
        break;
      } catch (error) {
        if (!activeRun()) return {done:true};
        if (!retry) continue;
        if (session.cloudCalls || !cloudEnabled() || !getConfig().textModel) throw error;
        session.cloudCalls++;
        session.cloudReason='两次本机决策未成功';
        const reply=await chatText({system:systemPrompt,user:decisionInput(flags),jsonMode:true});
        selected={decision:validateDecision(parseModelJSON(reply),flags),adapter:false};
        session.engine='cloud-assisted';
      }
    }
    return {attempts:attempts+1,selected,started};
  }
  // 执行节点：再次检查状态，执行工具并在事务中保存结果与进度。
  async function act({selected,started}) {
    const current=activeRun();
    if (!current) return {done:true};
    const action=validateDecision(selected.decision,stateFor(current));
    const step=getDb().prepare('SELECT id FROM agent_step WHERE run_id=? AND version=? AND tool=?').get(id,expectedVersion,action.tool);
    if (step) throw new Error('工具重复执行且没有新增信息，任务已暂停');
    const state=JSON.parse(current.state);
    const result=await executeTool(op,current,action,state,session);
    const committed=transaction(db=>{
      if (!activeRun()) return false;
      for(const write of result.writes||[]) db.prepare('UPDATE agent_attachment SET extracted=?,fields=CASE WHEN confirmed=0 THEN ? ELSE fields END WHERE id=? AND run_id=?')
        .run(JSON.stringify(write.extraction),JSON.stringify(write.fields),write.id,id);
      const delta=session.cloudCalls-session.committedCloudCalls;
      const telemetry={cloudCalls:delta,cloudReason:delta?session.cloudReason:null,peakBytes:selected.peakBytes||0,repaired:selected.repaired===true};
      db.prepare('INSERT INTO agent_step(run_id,version,tool,engine,result,elapsed_ms,created_at) VALUES (?,?,?,?,?,?,?)')
        .run(id,expectedVersion,action.tool,session.engine+(selected.adapter?'-lora':''),JSON.stringify({...result.result,telemetry}),Date.now()-started,now());
      db.prepare('UPDATE agent_run SET state=?,status=?,report=?,message=?,updated_at=? WHERE id=?')
        .run(JSON.stringify({...state,...result.state,cloudCalls:(state.cloudCalls||0)+delta}),result.status || 'RUNNING',result.report?JSON.stringify(result.report):null,
          result.status==='WAITING_INPUT'?'请补齐清单中的材料后继续':null,now(),id);
      return true;
    });
    if (!committed) return {done:true};
    session.committedCloudCalls=session.cloudCalls;
    return {done:!!result.status};
  }
  try {
    // 在规划和执行之间循环，直到完成、等待补件或任务停止。
    const graph=new StateGraph(graphState)
      .addNode('plan',plan).addNode('act',act)
      .addEdge(START,'plan')
      .addConditionalEdges('plan',state=>state.done?END:'act')
      .addConditionalEdges('act',state=>state.done?END:'plan')
      .compile();
    await graph.invoke({attempts:0,done:false},{recursionLimit:27});
  } catch (error) {
    getDb().prepare("UPDATE agent_run SET status='PAUSED',message=?,updated_at=? WHERE id=? AND status='RUNNING' AND version=?")
      .run((session.cloudCalls?'云端辅助未完成。':'')+error.message,now(),id,expectedVersion);
  }
}
export function startRun(op,id,version,choose) {
  const run=access(op,id);
  requireEditable(op,run);
  requireVersion(run,version);
  if (run.status==='CANCELLED') fail('已取消任务，请新建任务');
  const view=getRun(op,id);
  if (view.status==='STALE') fail('请先保存更新后的材料，再继续','STALE',409);
  if (['COMPLETE','WAITING_INPUT'].includes(view.status)) return view;
  if (running.has(id)) fail('任务正在停止，请稍后重试','RUN_BUSY',409);
  getDb().prepare("UPDATE agent_run SET status='RUNNING',message=NULL,updated_at=? WHERE id=?").run(now(),id);
  const promise=runLoop(op,id,choose).finally(()=>running.delete(id));
  running.set(id,promise);
  return getRun(op,id);
}
export async function waitForRun(id) { await running.get(id); }
export async function stopRuns() {
  getDb().prepare("UPDATE agent_run SET status='PAUSED',message='服务停止，稍后可继续' WHERE status='RUNNING'").run();
  await Promise.allSettled([...running.values()]);
}
