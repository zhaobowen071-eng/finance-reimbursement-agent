import { readFileSync, readdirSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hotelCities, hotelRate } from '../policy/hotels.js';

const dir=fileURLToPath(new URL('./',import.meta.url));
const hash=data=>createHash('sha256').update(data).digest('hex');
const rows=[];
const read=p=>readFileSync(dir+p,'utf8');
// 按二级标题读取模拟制度；当前只取空行分隔后的前三段。
for(const file of readdirSync(dir+'company').filter(f=>f.endsWith('.md')).sort()){
  const raw=read('company/'+file);
  for(const chunk of raw.split(/^## /m).slice(1)){
    const [heading,meta,text]=chunk.trim().split(/\n\s*\n/);
    const id=meta.match(/条款编号：(FIN-\d+)/)[1];
    rows.push({scope:'company',id,docId:file,title:heading,section:file.slice(0,-3),text,source:'company/'+file,sha256:hash(raw),version:'SIM-FIN-2026-01 v1.0',from:'2000-01-01',until:'2027-01-01'});
  }
}
// Local administrators can add dated policy documents here; changes take effect on restart.
const importErrors=[];
function validDate(d){
  return typeof d==='string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10)===d;
}
// 导入文件以 section 为条款，检查编号、内容和适用日期。
const importDir=dir+'imports';
for(const file of (existsSync(importDir)?readdirSync(importDir):[]).filter(f=>f.endsWith('.json')).sort()){
  try {
    const raw=read('imports/'+file),doc=JSON.parse(raw);
    if(![doc.title,doc.version].every(v=>typeof v==='string'&&v.trim()) || !validDate(doc.from) || (doc.until && (!validDate(doc.until)||doc.until<=doc.from)) || !Array.isArray(doc.sections)|| !doc.sections.length) throw Error('版本、生效区间或条款列表无效');
    const ids=new Set(rows.map(r=>r.id));
    const clauses=doc.sections.map(c=>{
      if(![c.id,c.heading,c.text].every(v=>typeof v==='string'&&v.trim()) || c.text.length>1800 || ids.has(c.id))throw Error('条款缺失、过长或编号重复');
      ids.add(c.id);
      return {scope:'internal',id:c.id,docId:file,title:doc.title,section:c.heading,text:c.text,source:'imports/'+file,sha256:hash(raw),version:doc.version,from:doc.from,until:doc.until};
    });
    rows.push(...clauses);
  }catch(e){importErrors.push(file+'：'+e.message);}
}
const raw=read('../policy/source.json'), policy=JSON.parse(raw);
for(const clause of policy.clauses){
  const p=clause.version===policy.supplement.id ? policy.supplement : policy;
  rows.push({scope:'school',id:clause.id,docId:p.id,title:p.title,section:clause.id+' · 第'+clause.page+'页',text:clause.text,source:p.url+'#page='+clause.page,sha256:hash(raw),version:p.id,from:p.effectiveFrom});
}
function hotel(city,date){
  const rates=['PROVINCIAL','SENIOR','OTHER'].map(rank=>hotelRate(city,date,rank)), page=rates[0].page;
  return {scope:'school',id:'住宿表-'+city,docId:policy.id,title:policy.title,section:'附件2 · '+city+' · 第'+page+'页',text:city+'在'+date+'的住宿标准为每人每晚省级及相当职级'+rates[0].cents/100+'元，厅级、正高及相当职级'+rates[1].cents/100+'元，其他人员'+rates[2].cents/100+'元。',source:policy.url+'#page='+page,sha256:hotelHash,version:policy.id,from:policy.effectiveFrom};
}
const hotelHash=hash(read('../policy/hotels.js'));
// 启动本地 Python 编码器，传入文本并读取 BGE 向量。
async function embed(texts){
  return new Promise((resolve,reject)=>{
    const proc=spawn(dir+'../../.venv/bin/python',[dir+'embed.py'],{stdio:['pipe','pipe','pipe']});
    const out=[],err=[];proc.stdout.on('data',d=>out.push(d));proc.stderr.on('data',d=>err.push(d));
    proc.on('error',reject);proc.stdin.on('error',reject);proc.on('close',code=>{
      if(code!==0)return reject(Error('本地向量模型加载失败 '+Buffer.concat(err).toString().slice(-250)));
      try{resolve(JSON.parse(Buffer.concat(out).toString()));}catch(e){reject(e);}
    });proc.stdin.end(JSON.stringify(texts));
  });
}
// 标题和正文用于向量化；内容或模型权重变化时使用新的缓存文件。
const docs=rows.map(r=>r.title+' '+r.text);
let vectors;
async function indexVectors(){
  const cache=dir+'vectors-'+hash(docs.join('\n')+hash(readFileSync(dir+'model/model_quantized.onnx'))).slice(0,16)+'.json';
  if(existsSync(cache))return JSON.parse(readFileSync(cache));
  const v=await embed(docs),tmp=cache+'.'+randomUUID();writeFileSync(tmp,JSON.stringify(v));renameSync(tmp,cache);return v;
}
const scopes=[{id:'company',label:'模拟公司制度',description:'课程模拟组织的报销制度。内置条款适用于 2027 年 1 月 1 日以前的模拟费用。'},{id:'school',label:'高校示例制度',description:'示例高校差旅条款，仅用于演示。'}];
if(rows.some(r=>r.scope==='internal')||importErrors.length)scopes.push({id:'internal',label:'本单位导入制度',description:['按本单位在本机导入的文件和费用日期查询。',...importErrors].join(' ')});
export function knowledgeInfo(){return {scopes:scopes.map(s=>({...s,chunks:rows.filter(r=>r.scope===s.id).length})),method:'中文 BGE 向量与双字词匹配'};}
// 按组织与日期过滤，再结合向量相似度和文字匹配排序。
export async function searchKnowledge({scope,query,limit=4,date}){
  date ||= new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
  const tokens=[...new Set((query.match(/[\p{L}\d]+/gu)||[]).flatMap(s=>Array.from(s.slice(1),(_,i)=>s.slice(i,i+2))))];
  const [v,[q]]=await Promise.all([vectors??=indexVectors().catch(e=>{vectors=null;throw e;}),embed(['为这个句子生成表示以用于检索相关文章：'+query])]);
  const found=[];
  rows.forEach((r,i)=>{
    if(r.scope!==scope || date<r.from || (r.until && date>=r.until))return;
    const lex=tokens.filter(t=>docs[i].includes(t)).length;
    const cos=v[i].reduce((sum,x,j)=>sum+x*q[j],0);
    if(cos<0.43 && !lex)return;
    found.push({...r,score:cos+0.15*Math.min(1,lex/4)+0.03*Math.min(2,tokens.filter(t=>r.title.includes(t)).length)});
  });
  if(scope==='school' && date>=policy.effectiveFrom && /住|酒店|宾馆/.test(query)){
    for(const city of hotelCities.filter(c=>query.includes(c)))found.push({...hotel(city,date),score:2});
  }
  const hits=found.sort((a,b)=>b.score-a.score).slice(0,limit);
  return {scope,query,date,hits,reason:hits.length?null:'no_evidence'};
}

