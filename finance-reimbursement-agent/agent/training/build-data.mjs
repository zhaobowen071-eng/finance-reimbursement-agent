import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { evaluate, policyDigest } from '../policy/rules.js';
import { allowedTools, systemPrompt, decisionInput } from '../decision.js';

const directory = new URL('./data-v2/', import.meta.url);
mkdirSync(directory, { recursive: true });
const manifest = { policyDigest, sampleType: '程序生成场景，调用真实规则函数得到工具结果；非真实业务单据', splits: {} };
const stages = ['read_document', 'parse_attachments', 'search_policy', 'recall_cases', 'check_duplicates', 'calculate_rules'];
const families = { train:['普通交通','未交审批','住宿标准','缺少票据'], valid:['科研超标','供宿证明'], test:['会议供餐','单位派车','历史日期','特殊人员'] };
for (const [split, count, offset] of [['train', 800, 0], ['valid', 100, 10000], ['test', 100, 20000]]) {
  const records = [], cases = [];
  for (let i = 0; i < count; i++) {
    const caseId = `${split}-${offset+i}`;
    const month = split === 'train' ? '06' : split === 'valid' ? '09' : '11';
    const day = `${2025}-${month}-${String(1 + i % 25).padStart(2, '0')}`;
    const complete = Math.floor(i/4) % 3 !== 1;
    const dossier = { purpose: `教学科研出差 ${caseId}`, fromDate: day, toDate: day, staffType: 'STAFF',
      rank: ['OTHER', 'SENIOR', 'PROVINCIAL'][i % 3], funding: i % 2 ? 'GENERAL' : 'RESEARCH',
      days: [{date:day,city:'北京',unitVehicle:i%2===0,providedMeals:false,providedLodging:false}],
      expenses: [{type:'TRANSPORT',amountCents:10000+i*13,currency:'CNY',date:day,transportClass:'高铁二等座',attachmentId:caseId+'-ticket'}] };
    const attachments = complete ? [{id:caseId+'-approval',kind:'APPROVAL',confirmed:true},
      {id:caseId+'-ticket',kind:'RECEIPT',confirmed:true,fields:{amountCents:10000+i*13,date:day,invoiceNo:caseId+'-ticket',merchant:'测试商户',currency:'CNY'}}] : [];
    const family=families[split][i%families[split].length];
    dossier.purpose=family+' '+caseId;
    if (family==='住宿标准' || family==='科研超标') {
      dossier.expenses[0]={...dossier.expenses[0],type:'HOTEL',city:'北京',nights:1,amountCents:family==='科研超标'?52000:30000};
      dossier.toDate=new Date(Date.parse(day)+86400000).toISOString().slice(0,10);
      dossier.days.push({...dossier.days[0],date:dossier.toDate});
      if(family==='科研超标') {dossier.funding='RESEARCH';dossier.rank='OTHER';}
    }
    if(family==='供宿证明') dossier.days[0].providedLodging=true;
    if(family==='会议供餐') {dossier.meeting=true;dossier.days[0].providedMeals=true;}
    if(family==='单位派车') dossier.days[0].unitVehicle=true;
    if(family==='历史日期') dossier.fromDate='2020-01-01';
    if(family==='特殊人员') dossier.staffType='STUDENT';
    if (complete && family==='供宿证明') attachments.push({kind:'LODGING_PROOF',confirmed:true});
    if (complete && family==='会议供餐') attachments.push({kind:'MEETING',confirmed:true});
    if (complete && day>='2025-11-18') attachments.push({kind:'PAYMENT',confirmed:true});
    const result = evaluate(dossier, attachments);
    const flags=['documentRead','attachmentsParsed','policyLoaded','memoryChecked','duplicatesChecked','rulesCalculated'];
    const state = Object.fromEntries(flags.map(f=>[f,false]));
    Object.assign(state,{missingCount:0,manualCount:0,attachmentCount:attachments.length,expenseCount:dossier.expenses.length});
    const step = (Math.floor(i/4) + i % 4 * 3) % 7;
    // Cover reachable states with different orders, including the late case lookup missed in v1.
    for(let j=0;j<step;j++) {
      const options=allowedTools(state);
      const available = options.length>1 && i%3===0 ? options.filter(t=>t!=='recall_cases') : options;
      const next=available[(i+j*7)%available.length];
      state[flags[stages.indexOf(next)]]=true;
      if(next==='calculate_rules') {state.missingCount=result.missing.length;state.manualCount=result.manual.length;}
    }
    const tools = allowedTools(state);
    const preferred = !state.attachmentsParsed && state.attachmentCount ? 'parse_attachments' :
      state.manualCount && !state.memoryChecked ? 'recall_cases' : 'search_policy';
    const tool = tools.includes(preferred) ? preferred : tools[(i+step)%tools.length];
    const summary = JSON.stringify({purpose:dossier.purpose,findings:state.rulesCalculated?result.missing.map(x=>x.code):[],
      manual:state.rulesCalculated?result.manual.map(x=>x.code):[],duplicateCount:0,memory:[]});
    const messages = [{role:'system',content:systemPrompt},{role:'user',content:decisionInput(state,summary)},
      {role:'assistant',content:JSON.stringify({tool,args:{}})}];
    records.push(JSON.stringify({messages}));
    cases.push({caseId,family,state,summary,expectedTool:tool,acceptableTools:tools,dossier,attachments,result});
  }
  const text = records.join('\n')+'\n';
  writeFileSync(new URL(split+'.jsonl',directory),text);
  writeFileSync(new URL(split+'-cases.json',directory),JSON.stringify(cases,null,2));
  manifest.splits[split] = {count,families:families[split],hash:createHash('sha256').update(text).digest('hex'),caseIds:cases.map(c=>c.caseId)};
}
manifest.limitations = '单据ID及业务场景族按集合隔离；工具状态格式属于统一接口。全部为合成工具路由样本，真实OCR及业务闭环另行验收。';
writeFileSync(new URL('manifest.json',directory),JSON.stringify(manifest,null,2));
console.log('Generated 800/100/100 state-action examples using actual policy tool outputs.');
