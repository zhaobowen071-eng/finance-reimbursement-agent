import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedTools, validateDecision } from '../agent/decision.js';
import { evaluate, hotelLimit } from '../agent/policy/rules.js';
import { trip, materials, payment } from '../examples/trip.js';
test('原始住宿表按目的地、职务和每晚日期取标准',()=>{
  assert.equal(hotelLimit('洛阳','2026-05-10','OTHER'),50000);
  assert.equal(hotelLimit('洛阳','2026-05-11','OTHER'),33000);
  assert.equal(hotelLimit('北京','2026-06-02','PROVINCIAL'),110000);
  assert.equal(hotelLimit('苏州','2026-06-02','OTHER'),38000);
  assert.equal(hotelLimit('虚构地区','2026-06-02','OTHER'),null);
});
test('关键识别字段与超30天、杭州适用范围有明确缺件或人工复核',()=>{
  const date='2026-10-10';
  const d={purpose:'边界用例',fromDate:date,toDate:date,submissionDate:'2026-11-11',rank:'OTHER',funding:'GENERAL',staffType:'STAFF',
    days:[{date,city:'杭州',unitVehicle:false,providedMeals:false,providedLodging:false}],
    expenses:[{type:'TRANSPORT',date,amountCents:40000,currency:'CNY',attachmentId:'a',transportClass:'高铁二等座'}]};
  const r=evaluate(d,[{id:'a',kind:'RECEIPT',confirmed:true,fields:{}},{kind:'APPROVAL',confirmed:true},{kind:'PAYMENT',confirmed:true}]);
  assert.equal(r.verdict,'NEEDS_MATERIALS');assert.equal(r.mealCents,0);assert.equal(r.incidentalsCents,0);
  assert(r.missing.some(x=>x.code==='RECEIPT_FIELDS'));assert(r.manual.some(x=>x.code==='SUBMISSION_DATE'));assert(r.manual.some(x=>x.code==='LOCAL_TRIP'));
});
test('只接受当前状态的合法工具，参数不能改写金额、任务或权限',()=>{
  const state={documentRead:true,attachmentsParsed:true,policyLoaded:true,duplicatesChecked:true,rulesCalculated:true};
  assert.deepEqual(allowedTools(state),['recall_cases']);
  const read={documentRead:true};
  assert.doesNotThrow(()=>validateDecision({tool:'search_policy',args:{query:'供餐期间如何计算伙食补助'}},read));
  for(const args of [{query:''},{query:'q'.repeat(161)},{query:'报销',scope:'company'},{query:'报销',owner:'OTHER_USER'}]) {
    assert.throws(()=>validateDecision({tool:'search_policy',args},read));
  }
  for(const choice of [{tool:'finish_report',args:{}},{tool:'recall_cases',args:'x'},{tool:'recall_cases',args:{runId:'other'}},{tool:'recall_cases',args:{},role:'finance'}]) assert.throws(()=>validateDecision(choice,state));
});

test('缺少支付凭据时不能提前出报告，补齐后可交财务复核', () => {
  const state = { documentRead: true, attachmentsParsed: true, policyLoaded: true,
    rulesCalculated: true, duplicatesChecked: true, memoryChecked: true };
  const before = evaluate(trip, materials);
  assert.deepEqual(before.missing.map(m => m.code), ['PAYMENT']);
  const waiting = { ...state, missingCount: before.missing.length };
  assert.deepEqual(allowedTools(waiting), ['request_materials']);
  assert.throws(() => validateDecision({ tool: 'finish_report', args: {} }, waiting));
  const after = evaluate(trip, [...materials, payment]);
  assert.equal(after.verdict, 'READY_FOR_REVIEW');
  assert.equal(after.requestedCents, 77000);
  assert.equal(after.mealCents, 20000);
  assert.equal(after.incidentalsCents, 16000);
  assert.deepEqual(allowedTools({ ...state, missingCount: after.missing.length }), ['finish_report']);
});

test('两笔费用共用一张票，合计超额时要求修正', () => {
  const ticket = trip.expenses[0];
  const split = { ...trip, expenses: [ticket, { ...ticket, amountCents: 1 }, trip.expenses[1]] };
  const result = evaluate(split, [...materials, payment]);
  assert.equal(result.verdict, 'NEEDS_CORRECTION');
  assert(result.violations.some(v => v.code === 'SHARED_FACE_AMOUNT'));
});
