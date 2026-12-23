export const trip = {
  purpose: '北京项目验收 · 模拟行程', fromDate: '2026-06-16', toDate: '2026-06-17',
  submissionDate: '2026-06-19', rank: 'OTHER', funding: 'GENERAL', staffType: 'STAFF', synthetic: true,
  days: ['2026-06-16', '2026-06-17'].map(date => ({
    date, city: '北京', unitVehicle: false, providedMeals: false, providedLodging: false
  })),
  expenses: [
    { type: 'TRANSPORT', date: '2026-06-16', transportClass: '高铁二等座', amountCents: 32000, currency: 'CNY', attachmentId: 'train' },
    { type: 'HOTEL', date: '2026-06-16', city: '北京', nights: 1, amountCents: 45000, currency: 'CNY', attachmentId: 'hotel' }
  ]
};

export const materials = [
  { id: 'approval', kind: 'APPROVAL', filename: '出差审批单（模拟）', confirmed: true, fields: {} },
  { id: 'train', kind: 'RECEIPT', filename: '高铁车票（模拟）', confirmed: true,
    fields: { invoiceNo: 'DEMO-TRAIN', date: '2026-06-16', amountCents: 32000, currency: 'CNY', merchant: '示例铁路' } },
  { id: 'hotel', kind: 'RECEIPT', filename: '住宿发票（模拟）', confirmed: true,
    fields: { invoiceNo: 'DEMO-HOTEL', date: '2026-06-16', amountCents: 45000, currency: 'CNY', merchant: '示例宾馆', buyer: '示例大学' } }
];
export const payment = { id: 'payment', kind: 'PAYMENT', filename: '支付凭据（模拟）', confirmed: true, fields: {} };
