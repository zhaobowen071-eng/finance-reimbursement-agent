import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { hotelRate } from './hotels.js';

const bytes = readFileSync(new URL('./source.json', import.meta.url));
export const policy = JSON.parse(bytes);
export const policyDigest = createHash('sha256').update(bytes).update(readFileSync(new URL('./hotels.js',import.meta.url))).update(readFileSync(new URL('./rules.js',import.meta.url))).digest('hex');
export const references = ids => [...new Set(ids)].map(id => {
  const clause = policy.clauses.find(row => row.id === id);
  if (!clause) throw new Error('未知制度条款 ' + id);
  return { ...clause, url: (clause.url || policy.url) + '#page=' + clause.page, version: clause.version || policy.id };
});

const dates = (from, to) => {
  if (!validDate(from) || !validDate(to) || to < from) return [];
  const count = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
  if (count > 90) return [];
  return Array.from({ length: count }, (_, i) => new Date(Date.parse(from) + i * 86400000).toISOString().slice(0, 10));
};
export function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}
export function hotelLimit(city,date,rank) {
  return validDate(date)?hotelRate(city,date,rank)?.cents ?? null:null;
}

const newerDate = d => d >= policy.supplement.effectiveFrom;

export function evaluate(dossier, attachments = []) {
  const missing = [], manual = [], violations = [], calculations = [];
  const issue = (target, code, message, clauseIds, field) => target.push({ code, message, clauseIds, field });
  const tripDays = dates(dossier.fromDate, dossier.toDate);
  const hasMaterial = kind => attachments.some(a => a.kind === kind && a.confirmed === true);
  const materialPrompt=(kind,upload,confirm)=>attachments.some(a=>a.kind===kind)?confirm:upload;
  if (!tripDays.length) issue(missing, 'TRIP_DATES', '请填写有效的出差起止日期（最长90天）', ['ART-24'], 'fromDate');
  if (!dossier.purpose?.trim()) issue(missing, 'PURPOSE', '请填写公务出差事由', ['ART-2'], 'purpose');
  if (!['PROVINCIAL', 'SENIOR', 'OTHER'].includes(dossier.rank)) issue(missing, 'RANK', '请确认人员职务档次', ['ART-5'], 'rank');
  if (!['GENERAL', 'RESEARCH'].includes(dossier.funding)) issue(missing, 'FUNDING', '请确认经费类型', ['ART-10'], 'funding');
  if (dossier.staffType !== 'STAFF') issue(manual, 'PERSON_SCOPE', '当前规则按教职工国内差旅核对，请人工确认该人员适用制度', ['ART-2']);
  if (tripDays.some(d => d < policy.effectiveFrom)) issue(manual, 'POLICY_DATE', '费用日期早于本制度生效日，请核对历史制度', ['ART-2']);
  if (tripDays.length && validDate(dossier.submissionDate)) {
    const departureEnd=new Date(dossier.toDate);
    const due=new Date(departureEnd);
    if(newerDate(dossier.toDate)) due.setUTCDate(due.getUTCDate()+30);
    else {
      due.setUTCDate(1);due.setUTCMonth(due.getUTCMonth()+1);
      const lastDay=new Date(Date.UTC(due.getUTCFullYear(),due.getUTCMonth()+1,0)).getUTCDate();
      due.setUTCDate(Math.min(departureEnd.getUTCDate(),lastDay));
    }
    if (dossier.submissionDate<dossier.toDate || Date.parse(dossier.submissionDate)>due.getTime()) issue(manual,'SUBMISSION_DATE','拟办理日期超出适用报销时限，须核对相关情况',[newerDate(dossier.toDate)?'2025-13':'ART-24']);
  }
  if (!hasMaterial('APPROVAL')) issue(missing, 'APPROVAL', materialPrompt('APPROVAL','请上传出差审批单或适用的线上请假审批单','对照已上传的审批单核对批准人、批准日期和行程后确认'), ['ART-3'], 'APPROVAL');
  if (dossier.meeting && !hasMaterial('MEETING')) issue(missing, 'MEETING', materialPrompt('MEETING','请上传会议或培训通知','请核对已上传的会议或培训通知'), ['ART-26'], 'MEETING');
  if (dossier.campusTransfer) issue(manual, 'CAMPUS_TRANSFER', '两校区间公务往来需按专项规定核对', ['ART-2', 'ART-31']);
  if (dossier.specialCircumstances?.trim()) issue(manual, 'SPECIAL', '已填写特殊情况，需人工核对审批与适用条款', ['ART-19', 'ART-20']);
  const expenses = Array.isArray(dossier.expenses) ? dossier.expenses : [];
  if (!expenses.length && !(tripDays.length===1 && dossier.days?.[0]?.unitVehicle===true)) issue(missing, 'EXPENSES', '请添加交通或住宿费用明细', ['ART-24'], 'expenses');
  const nightsCovered = new Set();
  let requestedCents = 0;
  const newer = tripDays.some(newerDate);
  if (newer && dossier.funding==='RESEARCH') issue(manual,'RESEARCH_SCOPE','科研经费分类须核对2025年规定，校内自主科研等不适用其科研经费口径',['2025-3']);
  if (newer && expenses.length && !hasMaterial('PAYMENT')) issue(missing,'PAYMENT',materialPrompt('PAYMENT','请提供公务卡或转账支付凭据。特殊结算方式须附说明及相应审批','请核对已上传的支付凭据或例外说明'),['2025-36','2025-37'],'PAYMENT');
  if (newer && dossier.paymentException) issue(manual,'PAYMENT_EXCEPTION','非公务卡或转账结算须人工核对例外审批',['2025-36','2025-37']);
  for (const [index, expense] of expenses.entries()) {
    const label = `第${index + 1}笔费用`;
    const amount = expense.amountCents;
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 100000000) {
      issue(missing, 'AMOUNT', label + '请填写有效金额', ['ART-33'], `expenses.${index}.amountCents`);
      continue;
    }
    requestedCents += amount;
    if (expense.currency !== 'CNY') issue(manual, 'CURRENCY', label + '需要人工核对币种与折算依据', ['ART-33']);
    if (!validDate(expense.date) || !tripDays.includes(expense.date)) issue(missing, 'EXPENSE_DATE', label + '日期应与行程一致', ['ART-24'], `expenses.${index}.date`);
    const material = attachments.find(a => a.id === expense.attachmentId);
    if (!material || material.kind !== 'RECEIPT') issue(missing, 'RECEIPT', label + '请关联票据原件', ['ART-24'], `expenses.${index}.attachmentId`);
    else if (!material.confirmed) issue(missing, 'CONFIRM_RECEIPT', label + '请对照原件确认识别字段', ['ART-33'], material.id);
    if (material?.confirmed && (!material.fields?.invoiceNo || !validDate(material.fields?.date) || !Number.isSafeInteger(material.fields?.amountCents) || !material.fields?.currency || !material.fields?.merchant))
      issue(missing,'RECEIPT_FIELDS',label+'请核对票据编号、开票方、金额、币种和日期',['ART-33'],material.id);
    if (material?.confirmed && validDate(material.fields?.date) && material.fields.date !== expense.date) issue(manual,'RECEIPT_DATE',label+'票据日期与费用日期不一致，请核对实际行程',['ART-33']);
    if (material?.confirmed && material.fields?.currency && material.fields.currency !== expense.currency) issue(violations,'RECEIPT_CURRENCY',label+'票据币种与费用币种不一致',['ART-33']);
    if (newer && expense.type==='HOTEL' && material?.confirmed && material.fields?.buyer !== policy.organization) issue(missing,'INVOICE_TITLE',label+'请核对住宿发票抬头为学校全称',['2025-31'],material.id);
    if (material?.confirmed && Number.isSafeInteger(material.fields?.amountCents) && amount > material.fields.amountCents)
      issue(violations, 'FACE_AMOUNT', label + '申请金额超过票面金额', ['ART-33']);
    if (expense.type === 'HOTEL') {
      const nights = Number(expense.nights);
      const stay = dates(expense.date, new Date(Date.parse(expense.date || 'invalid') + (nights - 1) * 86400000).toJSON()?.slice(0, 10));
      if (!Number.isInteger(nights) || nights < 1 || !stay.length || stay.some(d => !tripDays.includes(d)) ||
          (tripDays.length > 1 && stay.includes(dossier.toDate))) {
        issue(missing, 'HOTEL_NIGHTS', label + '请核对住宿晚数和入住日期', ['ART-18']);
        continue;
      }
      const rates = stay.map(d => hotelRate(expense.city, d, dossier.rank));
      const limits = rates.map(rate=>rate?.cents ?? null);
      if (limits.some(x => x === null)) {
        issue(manual, 'HOTEL_CITY', label + '目的地标准尚未核验，请按原始住宿限额表核对', ['APP-2']);
        continue;
      }
      let limitCents = limits.reduce((sum, value) => sum + value, 0);
      if (tripDays.length === 1) {
        limitCents = Math.floor(limitCents / 2);
        issue(manual, 'DAY_ROOM', '当天往返午休住宿须核对部门负责人批准', ['ART-22']);
      }
      for (const day of stay) {
        if (nightsCovered.has(day)) issue(manual, 'OVERLAPPING_HOTEL', '存在同日多笔住宿，须核对人员及分摊', ['ART-18']);
        nightsCovered.add(day);
      }
      calculations.push({ type: 'HOTEL', expenseIndex: index, amountCents: amount, limitCents, nightly:stay.map((date,i)=>({date,...rates[i],url:policy.url+'#page='+rates[i].page})), clauseIds: ['ART-10', 'ART-18', 'APP-2'] });
    } else if (expense.type === 'TRANSPORT') {
      const classes = { OTHER: ['高铁二等座', '火车硬座', '火车硬卧', '经济舱', '客车'], SENIOR: ['高铁二等座', '高铁一等座', '火车硬座', '火车硬卧', '火车软座', '火车软卧', '经济舱', '客车'], PROVINCIAL: ['高铁二等座', '高铁一等座', '高铁商务座', '火车硬座', '火车硬卧', '火车软座', '火车软卧', '经济舱', '头等舱', '客车'] };
      if (!expense.transportClass) issue(missing, 'CLASS', label + '请填写交通工具等级', ['ART-5']);
      else if (!classes[dossier.rank]?.includes(expense.transportClass)) issue(manual, 'CLASS_LIMIT', label + '交通等级超标或需要专项核对', ['ART-5']);
      if (expense.trainHours > 12) issue(manual, 'LONG_TRAIN', '连续乘车超过12小时，需凭车票核对加发伙食补助', ['ART-12']);
    } else issue(manual, 'EXPENSE_TYPE', label + '费用类型需要专项核对', ['ART-24']);
  }
  const hotelRows=calculations.filter(c=>c.type==='HOTEL');
  const hotelTotal=hotelRows.reduce((n,c)=>n+c.amountCents,0), hotelCap=hotelRows.reduce((n,c)=>n+c.limitCents,0);
  if (hotelTotal>hotelCap) {
    const exception=dossier.funding==='RESEARCH' && hotelTotal<=Math.floor(hotelCap*110/100);
    issue(exception?manual:violations,'HOTEL_EXCESS',exception?'单次出差住宿统筹超标在10%以内，须核对项目负责人及部门负责人批准':'单次出差住宿统筹金额超过已核验限额',['ART-10','ART-18']);
  }
  const linkedAmounts=new Map();
  for(const e of expenses) if(e.attachmentId && Number.isSafeInteger(e.amountCents)) linkedAmounts.set(e.attachmentId,(linkedAmounts.get(e.attachmentId)||0)+e.amountCents);
  for(const [id,total] of linkedAmounts) {const a=attachments.find(a=>a.id===id);if(Number.isSafeInteger(a?.fields?.amountCents)&&total>a.fields.amountCents) issue(violations,'SHARED_FACE_AMOUNT','同一票据分摊申请金额合计超过票面金额',['ART-33']);}
  const declarations = dossier.days || [];
  let mealCents = 0, incidentalsCents = 0;
  for (const date of tripDays) {
    const day = declarations.find(d => d.date === date);
    if (!day?.city || !['unitVehicle', 'providedMeals', 'providedLodging'].every(k => typeof day[k] === 'boolean')) {
      issue(missing, 'DAY_FACTS', date + '请确认当天最后目的地、派车、供餐和供宿情况', ['ART-12', 'ART-15', 'ART-18'], date);
      continue;
    }
    let meal = /西藏|拉萨|青海|西宁|玉树|果洛|海北|黄南|海东|海南州|海西|新疆|乌鲁木齐|石河子|克拉玛依|昌吉|伊犁|阿勒泰|博州|吐鲁番|哈密|巴州|和田|克州|喀什|阿克苏|塔城/.test(day.city) ? 12000 : 10000;
    let incidental = day.unitVehicle ? 4000 : 8000;
    if (/杭州|萧山|余杭|临平|钱塘|富阳|临安/.test(day.city)) {meal=0;incidental=0;issue(manual,'LOCAL_TRIP',date+'杭州常驻地及偏远地区公务须按专门条件核对，不自动计发一般差旅补助',['ART-2','ART-23']);}
    if (day.providedMeals || dossier.campusTransfer) { meal = 0; incidental = 0; }
    if (day.providedLodging && !hasMaterial('LODGING_PROOF')) issue(missing, 'LODGING_PROOF', date + materialPrompt('LODGING_PROOF','请补充接待方提供住宿的证明','请核对已上传的供宿证明'), ['ART-19'], 'LODGING_PROOF');
    if (tripDays.length > 1 && !day.providedLodging && !nightsCovered.has(date) && date !== dossier.toDate) {
      issue(manual, 'NO_HOTEL', date + '住宿凭证未覆盖，补助暂不计入，须核对分段及例外审批', ['ART-19']);meal=0;incidental=0;
    }
    mealCents += meal; incidentalsCents += incidental;
    calculations.push({ type: 'ALLOWANCE', date, city: day.city, mealCents: meal, incidentalsCents: incidental, clauseIds: ['ART-12', 'ART-15', 'ART-18', 'ART-31'] });
  }
  if (newer) calculations.push({type:'SOURCE',clauseIds:['2025-13','2025-31','2025-36','2025-37','2025-39']});
  const verdict = violations.length ? 'NEEDS_CORRECTION' : missing.length ? 'NEEDS_MATERIALS' : manual.length ? 'MANUAL_REVIEW' : 'READY_FOR_REVIEW';
  return { verdict, missing, manual, violations, calculations, requestedCents, mealCents, incidentalsCents,
    estimatedTotalCents: requestedCents + mealCents + incidentalsCents,
    policyId: policy.id, policyDigest, validity: policy.currentValidity,
    citations: references([...missing, ...manual, ...violations, ...calculations].flatMap(x => x.clauseIds)) };
}
