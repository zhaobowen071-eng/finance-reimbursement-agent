export function employeeActions(missing) {
 const actions=new Set();
 const rules=[
  [/参会证明|会议签到|参会凭证/,'请补充参会证明'],[/会议通知|邀请函/,'请补充会议通知'],
  [/出差审批|出差批准|出差申请|紧急出差.*补批|事前申请|业务批准|事前.*批准|紧急出差补批/,'请补充出差审批单'],[/采购.*明细|购买明细|采购清单|明细清单/,'请补充采购明细清单'],
  [/验收|领取/,'请补充验收或领取凭证'],[/业务用途|用途说明/,'请补充费用用途说明'],
  [/支付凭证|支付记录|支付截图|付款凭证/,'请补充支付凭证'],[/无票.*原因|无票说明/,'请补充无票原因说明'],
  [/酒店|入住|住宿/,'请补充酒店发票和入住明细'],[/行程单|订票|车票/,'请补充行程或订票凭证'],
  [/超标|例外.*审批|特殊.*审批/,'请调整超标金额，或补充项目负责人和财务的审批材料'],
  [/汇率|外币|折算/,'请补充币种和人民币折算依据'],[/业务时长|工作时长|业务小时|时长佐证|时长证明/,'请填写每天的实际业务时长'],
  [/供餐|早餐|午餐|晚餐/,'请说明每天是否提供早、午、晚餐'],
  [/开票日期|发票.*日期|日期.*发票|票据.*日期/,'请核对并补充发票日期'],[/识别字段|用户确认|原件核对/,'请对照原件核对票号、金额和日期'],[/发票|票据原件/,'请补充清晰的票据原件']
 ];
 for(const value of missing){
  if(typeof value!=='string')continue;
  if(/时长.*证明/.test(value)){actions.add('请补充每天实际业务时长的证明');continue;}
  if(/行程.*时长|时长.*行程/.test(value)){actions.add('请补充实际行程和每天业务时长证明');continue;}
  if(/金额/.test(value)&&/日期/.test(value)){actions.add('请核对票据金额和开票日期');continue;}
  const exception=/超标|例外.*审批|特批/.test(value);
  const fieldCheck=/日期|确认|核对/.test(value)&&/票据|发票/.test(value);
  const matches=rules.filter(([re,action])=>re.test(value)&&!((exception||fieldCheck)&&action==='请补充酒店发票和入住明细'));
  // 具体发票要求已覆盖时，不再追加泛称“票据原件”。
  for(const [,action] of matches)if(action!=='请补充清晰的票据原件'||matches.length===1)actions.add(action);
  if(!matches.length)actions.add('请联系财务确认需补充的材料');
 }
 if(actions.has('请核对票据金额和开票日期'))actions.delete('请核对并补充发票日期');
 if(actions.has('请对照原件核对票号、金额和日期'))actions.delete('请核对并补充发票日期');
 return [...actions];
}

// 员工可见文本只由系统目录生成。自由文本留在财务意见内。
export const supplementCatalog = {
  PURCHASE_ITEMS: '补充办公用品采购明细清单',
  PURPOSE: '补充费用的具体业务用途说明',
  ACCEPTANCE: '补充验收或领取凭证',
  INVOICE: '补充清晰的票据原件',
  PAYMENT: '补充支付凭证',
  NO_INVOICE: '补充无票原因说明及可核对的替代证明',
  ATTENDANCE: '补充参会证明',
  MEETING_NOTICE: '补充会议通知或邀请函',
  TRIP_APPROVAL: '补充出差审批单或紧急出差补批依据',
  TICKET: '补充行程单或订票凭证',
  ITINERARY: '补充实际行程和行程变更依据',
  HOTEL_INVOICE: '补充住宿发票',
  HOTEL_DETAILS: '补充入住明细',
  AMOUNT: '对照票据原件核对票面金额和申请金额，修正不一致的字段',
  INVOICE_FIELDS: '对照票据原件核对票号、商户、开票日期和票面金额，修正不一致的字段',
  CURRENCY: '补充原币币种、汇率及折合人民币的计算依据',
  WORK_HOURS: '填写每一天的实际业务时长',
  HOURS_EVIDENCE: '补充每天实际业务时长的证明',
  MEALS: '说明每一天是否提供早餐、午餐和晚餐',
  EXCEPTION: '调整超标金额，或补充对应费用的项目负责人特批与财务例外复核材料',
  RECEPTION: '补充接待事由、参加人员及事前批准依据',
  PROXY: '补充本次代办的有效授权依据',
  OTHER: '目录之外的缺件，由财务核实后写明'
};

export function normalizeSupplements(context, missing) {
  const items = context.document.items.map(i => i.itemNo);
  const clauseIds = new Set(context.policy.clauses.map(c => c.id));
  const actions = new Set();
  let manual = false;
  for (const item of missing) {
    const whole = item?.itemNo === '整单' || item?.itemNo === context.document.rbNo;
    const index = items.indexOf(item?.itemNo);
    if (!Object.hasOwn(supplementCatalog, item?.code) || item.code === 'OTHER' ||
        (!whole && index < 0) || !Array.isArray(item.clauseIds) || !item.clauseIds.length ||
        item.clauseIds.some(id => !clauseIds.has(id))) {
      manual = true;
      continue;
    }
    const target = whole ? '' : `第${index + 1}条费用：`;
    actions.add(target + '请' + supplementCatalog[item.code]);
  }
  const list = [...actions];
  if (list.map((action,index)=>`${index+1}. ${action}`).join('\n').length > 3600) throw new Error('补件清单过长，请财务人工复核');
  return { actions: list, manual };
}

export function supplementActions(report) {
  return report?.supplements ?? employeeActions(report?.opinion?.missingMaterials ?? []);
}
