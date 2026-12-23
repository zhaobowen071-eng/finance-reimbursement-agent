import { createKnowledgeView } from './knowledge.js';
const app=document.querySelector('#app');
let knowledgeView, user, runs=[], preview=null, selected=null, page='tasks', status, timer, busy=false;
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const reviewLabels={PENDING:'待财务审批',APPROVED:'已同意',REJECTED:'已拒绝'};
const isFinance=()=>!!user?.canHandleControlled;
const locked=()=>['PENDING','APPROVED'].includes(selected?.submission?.status);
const runLabel=r=>reviewLabels[r.submission?.status]||labels[r.status];
let reviewFilter='PENDING';
const labels={DRAFT:'待预审',RUNNING:'正在核查',WAITING_INPUT:'等待补件',PAUSED:'已暂停',COMPLETE:'预审完成',STALE:'需要重新核查',CANCELLED:'已取消',READY_FOR_REVIEW:'材料可供财务复核',MANUAL_REVIEW:'需要人工复核',NEEDS_CORRECTION:'需要修正',NEEDS_MATERIALS:'需要补充材料'};
const tools={read_document:'读取出差单据',parse_attachments:'识别与读取材料',search_policy:'查询适用制度',recall_cases:'查找已确认记忆',check_duplicates:'核对重复票据',calculate_rules:'计算限额与补助',request_materials:'保存补件清单',finish_report:'生成预审报告'};
const materialNames={RECEIPT:'票据',APPROVAL:'出差审批单',MEETING:'会议通知',LODGING_PROOF:'供宿证明',PAYMENT:'支付凭据 / 例外说明',OTHER:'其他材料'};
const money=value=>(Number(value||0)/100).toFixed(2);
const key=()=>crypto.randomUUID();
function toast(message){const el=document.querySelector('#toast');el.textContent=message;el.style.display='block';setTimeout(()=>el.style.display='none',5000);}
async function api(path,method='GET',body){
  const response=await fetch('/api/'+path,{method,headers:{'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
  const result=await response.json();
  if(!response.ok || result.ok===false)throw new Error(result.message||result.error?.message||'操作未完成');
  return result.data;
}
async function action(fn){if(busy)return;busy=true;try{await fn();}catch(error){toast(error.message);}finally{busy=false;}}
function login(){
  clearInterval(timer);
  knowledgeView=null;user=null;selected=null;runs=[];preview=null;page='tasks';reviewFilter='PENDING';
  app.innerHTML=`<form class="login" id="login"><h1>财务报销 Agent</h1><p class="muted">填报与财务分工 · 预审、提交与审批</p><label><span>本机账号</span><input name="empNo" autocomplete="username" required></label><label><span>密码</span><input name="password" type="password" autocomplete="current-password" required></label><button class="primary">登录</button><p id="login-error" class="error" role="alert"></p></form>`;
  document.querySelector('#login').onsubmit=event=>{event.preventDefault();action(async()=>{
    try{const result=await api('auth/login','POST',Object.fromEntries(new FormData(event.target)));user=result.user;await boot();}
    catch(error){document.querySelector('#login-error').textContent=error.message;}
  });};
}
function shell(content){
  app.innerHTML=`<div class="shell"><aside class="sidebar"><div><div class="brand">财务报销 Agent</div><div class="scope">${isFinance()?'财务审批工作台':'填报工作台 · 差旅预审'}</div></div><nav aria-label="工作区"><button data-page="tasks" class="${page==='tasks'?'active':''}">${isFinance()?'报销审批':'我的报销'}</button><button data-page="knowledge" class="${page==='knowledge'?'active':''}">制度问答</button><button data-page="memory" class="${page==='memory'?'active':''}">已确认记忆</button><button data-page="model" class="${page==='model'?'active':''}">模型与制度</button></nav>${page==='tasks'?`${isFinance()?'':'<button id="new-run">新建差旅预审</button>'}<div class="run-list">${runs.map(r=>`<button class="run-item" data-run="${r.id}"><strong>${esc(r.dossier.purpose||'未填写事由')}</strong><small>${runLabel(r)} · ${esc(r.dossier.fromDate||'日期待填')}</small></button>`).join('')||'<p class="empty">尚无预审任务</p>'}</div>` : ''}<footer><p>${esc(user.empName||user.empNo)} · ${esc(user.empNo)}</p><p>${isFinance()?'财务账号':'填报账号'}</p><button class="link-button" id="logout">退出登录</button></footer></aside><main class="workspace">${content}</main></div>`;
  document.querySelectorAll('[data-page]').forEach(b=>b.onclick=()=>action(async()=>{page=b.dataset.page;history.replaceState(null,'',location.pathname+location.search+(page==='knowledge'?'#knowledge':''));await render();}));
  document.querySelectorAll('[data-run]').forEach(b=>b.onclick=()=>action(async()=>{selected=await api('agent/runs/'+b.dataset.run);page='tasks';await render();}));
  document.querySelector('#new-run')?.addEventListener('click',()=>action(async()=>{selected=await api('agent/runs','POST',{idemKey:key(),dossier:{staffType:'STAFF',rank:'OTHER',funding:'GENERAL',expenses:[],days:[]}});await refresh();}));
  document.querySelector('#logout').onclick=()=>action(async()=>{await api('auth/logout','POST',{});login();});
}
function input(name,label,value,type='text'){return `<label><span>${label}</span><input name="${name}" type="${type}" value="${esc(value)}"></label>`;}
function select(name,label,value,options){return `<label><span>${label}</span><select name="${name}">${options.map(([v,t])=>`<option value="${v}" ${v===value?'selected':''}>${t}</option>`).join('')}</select></label>`;}
function check(name,label,value){return `<label class="checkbox"><input name="${name}" type="checkbox" ${value?'checked':''}><span>${label}</span></label>`;}
function expenseHTML(e,index){
  return `<section class="expense" data-expense="${index}"><div class="expense-head"><h3>费用明细 ${index+1}</h3><button type="button" data-remove="${index}" class="link-button">移除</button></div><div class="form-grid">${select('type','费用类型',e.type,[['TRANSPORT','交通'],['HOTEL','住宿']])}${input('amount','申请金额（元）',money(e.amountCents),'number')}${input('date','费用日期',e.date,'date')}${input('city','目的地城市',e.city)}${input('nights','住宿晚数',e.nights||1,'number')}${select('transportClass','交通等级',e.transportClass||'高铁二等座',['高铁二等座','高铁一等座','高铁商务座','火车硬座','火车硬卧','火车软卧','经济舱','头等舱','客车'].map(v=>[v,v]))}${select('attachmentId','关联票据',e.attachmentId||'',[['','请选择票据'],...selected.attachments.filter(a=>a.kind==='RECEIPT').map(a=>[a.id,a.filename])])}${select('currency','币种',e.currency||'CNY',[['CNY','人民币'],['OTHER','其他（需复核）']])}</div></section>`;
}
function readForm(){
  const f=document.querySelector('#dossier-form');if(!f)return selected.dossier;
  const data=new FormData(f), value={...selected.dossier};
  for(const name of ['purpose','fromDate','toDate','submissionDate','rank','funding','staffType','specialCircumstances'])value[name]=data.get(name)||'';
  for(const name of ['meeting','campusTransfer','paymentException'])value[name]=data.get(name)==='on';
  value.expenses=[...f.querySelectorAll('[data-expense]')].map(row=>{
    const get=name=>row.querySelector(`[name="${name}"]`).value;
    return {type:get('type'),amountCents:Math.round(Number(get('amount'))*100),date:get('date'),city:get('city'),nights:Number(get('nights')),transportClass:get('transportClass'),attachmentId:get('attachmentId'),currency:get('currency')};
  });
  value.days=[...f.querySelectorAll('[data-day]')].map(row=>({date:row.dataset.day,city:row.querySelector('[name="dayCity"]').value.trim(),
    ...Object.fromEntries(['unitVehicle','providedMeals','providedLodging'].map(k=>[k,row.querySelector(`[name="${k}"]`).checked]))}));
  return value;
}
async function saveDossier(){selected=await api('agent/runs/'+selected.id,'PUT',{version:selected.version,idemKey:key(),dossier:readForm()});}
function attachmentHTML(a){
  return `<section class="attachment" data-attachment="${a.id}"><header><div><strong>${esc(a.filename)}</strong><br><small>${materialNames[a.kind]} · ${a.confirmed?'已人工核对':'待人工核对'} · ${esc(a.extracted?.engine||'待识别')}</small></div><button type="button" class="link-button" data-open="${a.id}">原件</button></header><details ${!a.confirmed?'open':''}><summary>识别字段与原文</summary><div class="fields">${input('invoiceNo','票据编号',a.fields.invoiceNo)}${input('merchant','开票方',a.fields.merchant)}${input('buyer','购买方抬头',a.fields.buyer)}${input('receiptCurrency','票面币种代码',a.fields.currency)}${input('faceAmount','票面金额（元）',a.fields.amountCents==null?'':money(a.fields.amountCents),'number')}${input('receiptDate','票据日期',a.fields.date,'date')}</div><p><small>对照原件核对字段和材料内容后确认。</small></p>${a.kind==='RECEIPT'&&a.extracted?.text&&selected.owner===user.empNo?check('trainCandidate','将核对结果留作本机训练候选',a.train_candidate):''}<button data-confirm="${a.id}" ${selected.status==='RUNNING'?'disabled':''}>${a.confirmed?'更新确认':'确认材料'}</button><button class="link-button" data-delete="${a.id}">移除</button><pre>${esc(a.extracted?.text||a.extracted?.error||'运行预审后显示识别文字。')}</pre></details></section>`;
}
function resultHTML(){
  const shown=preview?.id===selected.id&&preview?.version===selected.version?preview.result:null;
  const r=selected.report||selected.state.calculation||shown;
  return `<section class="panel" id="findings"><h2>核查结果</h2>${selected.message?`<p class="attention">${esc(selected.message)}</p>`:''}${r?`<p class="status">${labels[r.verdict]}${r===shown?' · 规则测算':''}</p><div class="amounts"><div><small>费用申请</small><b>¥${money(r.requestedCents)}</b></div><div><small>伙食补助测算</small><b>¥${money(r.mealCents)}</b></div><div><small>公杂费测算</small><b>¥${money(r.incidentalsCents)}</b></div></div>${[...r.missing,...r.manual,...r.violations].map(x=>`<div class="finding">${esc(x.message)}<br><small>${x.clauseIds.join(' / ')}</small></div>`).join('')}${r.cloudHintStatus?`<p class="muted">云端辅助 · ${esc(r.cloudHintStatus)}${r.cloudHint?'：'+esc(r.cloudHint):''}</p>`:''}${(r.duplicates||[]).map(x=>`<p class="attention">${esc(x.kind)}</p>`).join('')}<details><summary>条款摘要与原文出处</summary>${r.calculations.filter(c=>c.type==='HOTEL').map(c=>`<div class="citation">住宿限额 ¥${money(c.limitCents)} · ${c.nightly.map(n=>`<a href="${esc(n.url)}" target="_blank" rel="noreferrer">${esc(n.date)}附件2第${n.page}页</a>`).join('、')}</div>`).join('')}${r.citations.map(c=>`<div class="citation"><a href="${esc(c.url)}" target="_blank" rel="noreferrer">${c.id} · 第${c.page}页</a><p>${esc(c.text)}</p></div>`).join('')}</details>`:'<p class="empty">保存行程并开始预审后，展示材料缺口、限额与引用依据。</p>'}</section><section class="panel"><h2>执行记录</h2>${selected.status==='RUNNING'?'<progress aria-label="正在执行工具"></progress>':''}<ul class="timeline">${selected.steps.filter(s=>s.version===selected.version).map(s=>`<li><div>${tools[s.tool]||esc(s.tool)}<small>${esc(s.engine)}${s.result.telemetry?.repaired?' · 限定工具重试':''}${s.result.telemetry?.cloudReason?' · '+esc(s.result.telemetry.cloudReason):''}</small></div><small>${(s.elapsed_ms/1000).toFixed(1)} 秒</small></li>`).join('')||'<li class="muted">尚未执行</li>'}</ul></section>`;
}
function tasks(){
  if(isFinance() || locked()){reviewTasks();return;}
  if(!selected){shell(`<div class="heading"><h1>我的报销</h1></div><section class="panel intro"><h2>从一份差旅材料开始</h2><p>新建任务，填写行程并上传票据。完成 Agent 预审后，点击「提交财务」，即可等待审批并查看处理理由。</p><p class="muted">高校示例制度 · 仅供演示</p><button id="sample">载入明确标注的测试行程</button></section>`);document.querySelector('#sample').onclick=()=>action(loadSample);return;}
  const d=selected.dossier;
  shell(`<div class="heading"><div><h1>${esc(d.purpose||'新建差旅预审')}</h1><p class="muted">${runLabel(selected)} · ${policyLabel()}</p></div><div class="toolbar">${selected.status==='STALE'&&selected.rb_no?'<button id="refresh-source">刷新关联单据</button>':''}<button id="save" ${selected.status==='RUNNING'?'disabled':''}>保存材料</button><button id="preview-rules" ${['RUNNING','CANCELLED','STALE'].includes(selected.status)?'disabled':''}>查看规则测算</button><button id="start" class="primary" ${['RUNNING','CANCELLED'].includes(selected.status)?'disabled':''}>${selected.status==='WAITING_INPUT'?'补件后继续':'开始预审'}</button><button id="cancel" ${selected.status==='CANCELLED'?'disabled':''}>取消任务</button>${selected.status==='COMPLETE'?'<button id="export">导出报告</button><button id="submit-finance" class="primary">提交财务</button>':''}</div></div>${historyHTML()}<div class="columns"><div><section class="panel"><h2>出差与费用</h2><form id="dossier-form"><fieldset ${selected.status==='RUNNING'?'disabled':''} class="dossier-fields"><div class="form-grid"><div class="wide">${input('purpose','公务出差事由',d.purpose)}</div>${input('fromDate','出发日期',d.fromDate,'date')}${input('toDate','返回日期',d.toDate,'date')}${input('submissionDate','拟办理报销日期',d.submissionDate,'date')}${select('rank','职务档次',d.rank,[['OTHER','其他人员'],['SENIOR','厅级及正高级'],['PROVINCIAL','省级及院士']])}${select('funding','经费类型',d.funding,[['GENERAL','一般经费'],['RESEARCH','科研项目经费']])}${select('staffType','人员身份',d.staffType,[['STAFF','教职工'],['STUDENT','学生（需专项复核）'],['OTHER','其他人员（需专项复核）']])}<div>${check('meeting','参加会议或培训',d.meeting)}${check('campusTransfer','跨校区公务',d.campusTransfer)}${check('paymentException','使用特殊结算方式',d.paymentException)}</div><div class="wide">${input('specialCircumstances','租车、无票等特殊情况',d.specialCircumstances)}</div></div><h3>逐日情况</h3><button type="button" id="make-days">按日期生成逐日记录</button>${(d.days||[]).map(day=>`<div class="day" data-day="${esc(day.date)}"><span>${esc(day.date)}</span><input name="dayCity" aria-label="${day.date}最后目的地" placeholder="当天最后目的地" value="${esc(day.city)}"><div class="flags">${check('unitVehicle','单位派车',day.unitVehicle)}${check('providedMeals','已享受会议等供餐',day.providedMeals)}${check('providedLodging','接待方提供住宿',day.providedLodging)}</div></div>`).join('')}${(d.expenses||[]).map(expenseHTML).join('')}<p><button type="button" id="add-expense">添加费用</button></p></fieldset></form></section><section class="panel"><h2>材料原件</h2><div class="file-controls">${select('kind','材料类别','RECEIPT',Object.entries(materialNames))}<label><span>上传 PDF、PNG、JPEG 或 TXT，单个最大8MB</span><input type="file" id="file" accept=".pdf,.png,.jpg,.jpeg,.txt" ${selected.status==='RUNNING'?'disabled':''}></label></div>${selected.attachments.map(attachmentHTML).join('')||'<p class="empty">尚未上传材料。上传后可核对识别字段。</p>'}</section></div><div>${resultHTML()}</div></div>`);
  document.querySelector('#refresh-source')?.addEventListener('click',()=>action(async()=>{selected=await api(`agent/runs/${selected.id}/refresh`,'POST',{version:selected.version,idemKey:key()});await refresh();}));
  document.querySelector('#submit-finance')?.addEventListener('click',()=>action(async()=>{await saveDossier();selected=await api(`agent/runs/${selected.id}/submit`,'POST',{version:selected.version,idemKey:key()});await refresh();toast('已提交财务审批');}));
  document.querySelector('#save').onclick=()=>action(async()=>{await saveDossier();await refresh();toast('已保存');});
  document.querySelector('#preview-rules').onclick=()=>action(async()=>{await saveDossier();preview={id:selected.id,version:selected.version,result:await api(`agent/runs/${selected.id}/preview`)};tasks();document.querySelector('#findings')?.scrollIntoView({block:'nearest'});});

    document.querySelector('#start').onclick=()=>action(async()=>{await saveDossier();preview=null;selected=await api('agent/runs/'+selected.id+'/resume','POST',{version:selected.version});await refresh();});
  document.querySelector('#cancel').onclick=()=>action(async()=>{selected=await api('agent/runs/'+selected.id+'/cancel','POST',{});await refresh();});
  document.querySelector('#make-days').onclick=()=>{const value=readForm();const start=Date.parse(value.fromDate),end=Date.parse(value.toDate);if(!Number.isFinite(start)||!Number.isFinite(end)||end<start||(end-start)/86400000>=90){toast('请填写有效的90天以内日期范围');return;}value.days=Array.from({length:(end-start)/86400000+1},(_,i)=>{const date=new Date(start+i*86400000).toISOString().slice(0,10);return value.days.find(d=>d.date===date)||{date,city:'',unitVehicle:false,providedMeals:false,providedLodging:false};});selected.dossier=value;tasks();};
  document.querySelector('#add-expense').onclick=()=>{selected.dossier=readForm();selected.dossier.expenses.push({type:'TRANSPORT',date:selected.dossier.fromDate,amountCents:0,currency:'CNY'});tasks();};
  document.querySelectorAll('[data-remove]').forEach(b=>b.onclick=()=>{selected.dossier=readForm();selected.dossier.expenses.splice(Number(b.dataset.remove),1);tasks();});
  document.querySelector('#file').onchange=event=>action(async()=>{
    const file=event.target.files[0];if(!file)return;if(file.size>8*1024*1024)throw new Error('文件超过8MB');
    const kind=document.querySelector('[name="kind"]').value;
    await saveDossier();
    const content=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=reject;r.readAsDataURL(file);});
    selected=await api('agent/runs/'+selected.id+'/attachments','POST',{version:selected.version,idemKey:key(),filename:file.name,mime:file.type||'text/plain',kind,content});await refresh();
  });
  document.querySelectorAll('[data-confirm]').forEach(b=>b.onclick=()=>action(async()=>{
    const row=b.closest('[data-attachment]'),get=n=>row.querySelector(`[name="${n}"]`).value;
    const fields={invoiceNo:get('invoiceNo'),merchant:get('merchant'),buyer:get('buyer'),date:get('receiptDate'),currency:get('receiptCurrency').trim().toUpperCase()};
    if(get('faceAmount')!=='')fields.amountCents=Math.round(Number(get('faceAmount'))*100);
    await saveDossier();selected=await api(`agent/runs/${selected.id}/confirm/${b.dataset.confirm}`,'POST',{version:selected.version,idemKey:key(),fields,trainCandidate:row.querySelector('[name="trainCandidate"]')?.checked===true});await refresh();
  }));
  document.querySelectorAll('[data-delete]').forEach(b=>b.onclick=()=>action(async()=>{selected=await api(`agent/runs/${selected.id}/attachments/${b.dataset.delete}`,'DELETE',{version:selected.version});await refresh();}));
  document.querySelectorAll('[data-open]').forEach(b=>b.onclick=()=>action(async()=>{const f=await api(`agent/runs/${selected.id}/attachments/${b.dataset.open}`);download(f.filename,Uint8Array.from(atob(f.content),c=>c.charCodeAt(0)),f.mime);}));
  const exportButton=document.querySelector('#export');if(exportButton)exportButton.onclick=()=>action(async()=>{const f=await api(`agent/runs/${selected.id}/export`);download(f.filename,f.content,'text/markdown;charset=utf-8');});
}

function historyHTML(){
  if(!selected?.reviewHistory?.length)return '';
  return `<section class="panel"><h2>提交与审批记录</h2>${selected.reviewHistory.map(r=>`<div class="review-record"><p><strong>${reviewLabels[r.status]}</strong> · 提交于 ${esc(new Date(r.submitted_at).toLocaleString('zh-CN'))}</p>${r.reason?`<p class="review-reason">${esc(r.reason)}</p><small>审批人 ${esc(r.reviewer)} · ${esc(new Date(r.reviewed_at).toLocaleString('zh-CN'))}</small>`:'<p class="muted">等待财务处理，材料已锁定。</p>'}</div>`).join('')}</section>`;
}
function reviewTasks(){
  const list=runs.filter(r=>reviewFilter==='ALL'||r.submission?.status===reviewFilter);
  const d=selected?.dossier;
  shell(`<div class="heading"><div><h1>${isFinance()?'财务审批':'报销进度'}</h1><p class="muted">${isFinance()?'查看填报人提交的报销，核对材料后给出审批意见。':'查看审批结果和财务意见。'}</p></div><button id="review-refresh">刷新列表</button></div>
    ${isFinance()?`<section class="panel"><div class="toolbar" aria-label="审批状态">${[['PENDING','待审批'],['APPROVED','已同意'],['REJECTED','已拒绝'],['ALL','全部']].map(([v,t])=>`<button data-filter="${v}" aria-pressed="${reviewFilter===v}">${t} · ${runs.filter(r=>v==='ALL'||r.submission?.status===v).length}</button>`).join('')}</div><div class="review-list">${list.map(r=>`<button class="review-row" data-review-run="${r.id}" aria-current="${selected?.id===r.id}"><span><strong>${esc(r.dossier.purpose)}</strong><small>填报人 ${esc(r.owner)} · ${esc(r.dossier.fromDate)} 至 ${esc(r.dossier.toDate)}</small></span><span>¥${money((r.dossier.expenses||[]).reduce((a,e)=>a+e.amountCents,0))}<small>${runLabel(r)}</small></span></button>`).join('')||'<p class="empty">当前没有这类报销。填报人完成预审并提交后，将显示在这里。</p>'}</div></section>`:''}
    ${d?`<div class="heading"><div><h2>${esc(d.purpose)}</h2><p class="muted">填报人 ${esc(selected.owner)} · ${runLabel(selected)}</p></div></div><div class="columns"><div><section class="panel"><h2>出差与费用</h2><p>${esc(d.fromDate)} 至 ${esc(d.toDate)}</p>${d.specialCircumstances?`<p>${esc(d.specialCircumstances)}</p>`:''}<div class="amounts"><div><small>申请费用合计</small><b>¥${money((d.expenses||[]).reduce((a,e)=>a+e.amountCents,0))}</b></div></div>${(d.expenses||[]).map(e=>`<div class="finding">${e.type==='HOTEL'?'住宿':'交通'} · ${esc(e.date)} · ${esc(e.city||e.transportClass)}<strong class="expense-amount">¥${money(e.amountCents)}</strong></div>`).join('')}<details><summary>逐日行程与用餐住宿情况</summary>${(d.days||[]).map(day=>`<p>${esc(day.date)} · ${esc(day.city)} · ${[day.unitVehicle?'单位派车':'自行交通',day.providedMeals?'已供餐':'未供餐',day.providedLodging?'已供宿':'未供宿'].join(' / ')}</p>`).join('')}</details></section><section class="panel"><h2>材料原件</h2>${selected.attachments.map(a=>`<section class="attachment"><header><div><strong>${esc(a.filename)}</strong><br><small>${materialNames[a.kind]} · ${a.confirmed?'已人工核对':'待核对'}</small></div><button data-open="${a.id}">查看原件</button></header><details><summary>识别字段与原文</summary><p>票号 ${esc(a.fields.invoiceNo||'未填')} · 开票方 ${esc(a.fields.merchant||'未填')} · 金额 ¥${money(a.fields.amountCents)}</p><pre>${esc(a.extracted?.text||'尚无识别原文')}</pre></details></section>`).join('')||'<p class="empty">无附件</p>'}</section>${historyHTML()}</div><div>${isFinance()&&selected.submission?.status==='PENDING'?`<section class="panel"><h2>审批意见</h2><form id="review-form"><label><span>同意或拒绝的理由（必填）</span><textarea name="reason" maxlength="1000" required placeholder="填写核对结果、同意依据或拒绝原因"></textarea></label><p class="muted">提交后会记录审批人和时间，填报人可以查看。</p><div class="toolbar"><button class="primary" type="submit" value="approve">同意报销</button><button class="danger" type="submit" value="reject">拒绝报销</button></div><p id="review-error" role="alert" class="error"></p></form></section>`:''}${resultHTML()}</div></div>`:'<p class="empty">选择一份报销查看材料和审批记录。</p>'}`);
  document.querySelector('#review-refresh').onclick=()=>action(refresh);
  document.querySelectorAll('[data-filter]').forEach(b=>b.onclick=()=>{reviewFilter=b.dataset.filter;selected=runs.find(r=>reviewFilter==='ALL'||r.submission?.status===reviewFilter)||null;reviewTasks();});
  document.querySelectorAll('[data-review-run]').forEach(b=>b.onclick=()=>action(async()=>{selected=await api('agent/runs/'+b.dataset.reviewRun);reviewTasks();}));
  document.querySelectorAll('[data-open]').forEach(b=>b.onclick=()=>action(async()=>{const f=await api(`agent/runs/${selected.id}/attachments/${b.dataset.open}`);download(f.filename,Uint8Array.from(atob(f.content),c=>c.charCodeAt(0)),f.mime);}));
  document.querySelector('#review-form')?.addEventListener('submit',e=>{e.preventDefault();const decision=e.submitter.value, reason=new FormData(e.target).get('reason');action(async()=>{
    const form=e.target;form.querySelectorAll('button').forEach(b=>b.disabled=true);
    try{selected=await api(`agent/runs/${selected.id}/${decision}`,'POST',{reason,version:selected.version,submissionId:selected.submission.id,idemKey:key()});await refresh();toast(decision==='approve'?'已同意报销':'已拒绝报销');}
    catch(error){form.querySelector('#review-error').textContent=error.message;form.querySelectorAll('button').forEach(b=>b.disabled=false);}
  });});
}

function policyLabel(){return status?.policy.title||'高校示例制度';}
function download(name,content,type){const url=URL.createObjectURL(new Blob([content],{type}));const link=document.createElement('a');link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),10000);}
async function loadSample(){selected=await api('agent/sample','POST',{idemKey:key()});await refresh();}
async function render(){
  if(page==='tasks'){tasks();return;}
  if(page==='knowledge'){await knowledgeView();return;}
  if(page==='memory'){
    const memories=await api('agent/memories');
    shell(`<div class="heading"><h1>已确认记忆</h1></div><section class="panel"><h2>添加记忆</h2><form id="memory-form"><div class="form-grid">${input('label','名称','')}${select('kind','类型','PREFERENCE',[['PREFERENCE','常用信息'],['CASE','已核实案例']])}<label class="wide"><span>内容</span><textarea name="content" required></textarea></label></div><p>${check('confirmed','我已核对这条信息',false)}</p><button>保存记忆</button></form></section><section class="panel"><h2>我的记忆</h2>${memories.map(m=>`<div class="memory"><strong>${esc(m.label)}</strong><p>${esc(m.content)}</p><small>${esc(m.created_at.slice(0,10))}</small><div class="toolbar"><button data-edit-memory="${m.id}">修改</button><button data-delete-memory="${m.id}">删除</button></div></div>`).join('')||'<p class="empty">确认过的信息会保存在这里，供后续任务查阅。</p>'}</section>`);
    document.querySelector('#memory-form').onsubmit=e=>{e.preventDefault();action(async()=>{const f=new FormData(e.target);await api('agent/memories','POST',{...Object.fromEntries(f),confirmed:f.get('confirmed')==='on',idemKey:key()});await render();});};
    document.querySelectorAll('[data-delete-memory]').forEach(b=>b.onclick=()=>action(async()=>{await api('agent/memories/'+b.dataset.deleteMemory,'DELETE',{});await render();}));
    document.querySelectorAll('[data-edit-memory]').forEach(b=>b.onclick=()=>action(async()=>{const m=memories.find(x=>x.id===b.dataset.editMemory);const content=prompt('修改已确认的记忆',m.content);if(content!==null){await api('agent/memories/'+m.id,'PUT',{content});await render();}}));
    return;
  }
  status=await api('agent/status');
  shell(`<div class="heading"><h1>模型与制度</h1></div><section class="panel"><h2>本地模型</h2><p>Qwen3-4B · MLX · 4-bit</p><p>${status.model.installed?'模型文件已安装':'模型文件待安装'} · ${status.model.active?'当前配置的训练版本 '+esc(status.model.active.version):'基础模型，训练权重尚未启用'}</p><p class="muted">${status.cloudEnabled?'本机优先。遇到识别故障时可能启用云端辅助，详情见执行记录。':'当前使用本机模式。'}</p></section><section class="panel"><h2>${esc(status.policy.title)}</h2><p>${esc(status.policy.currentValidity)}</p><p><a href="${esc(status.policy.url)}" target="_blank" rel="noreferrer">查看制度原始来源</a></p><p>${esc(status.connection)}</p><details><summary>已录入条款</summary>${status.policy.clauses.map(c=>`<div class="citation"><strong>${c.id} · 第${c.page}页</strong><p>${esc(c.text)}</p></div>`).join('')}</details></section>`);
}
async function refresh(){runs=await api('agent/runs');if(selected)selected=runs.find(r=>r.id===selected.id)||null;else if(isFinance())selected=runs.find(r=>r.submission?.status==='PENDING')||null;page='tasks';tasks();}
async function boot(){
  const view=createKnowledgeView({api,esc,shell,visible:()=>page==='knowledge'&&knowledgeView===view});
  knowledgeView=view;
  status=await api('agent/status');
  if(location.hash==='#knowledge'){page='knowledge';runs=await api('agent/runs');await render();}
  else await refresh();
  clearInterval(timer);timer=setInterval(async()=>{if(busy||page!=='tasks'||selected?.status!=='RUNNING'||locked())return;try{selected=await api('agent/runs/'+selected.id);tasks();}catch(error){toast(error.message);}},2500);}
try{user=await api('auth/me');await boot();}catch{login();}
