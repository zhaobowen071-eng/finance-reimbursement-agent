import { readFileSync } from 'node:fs';

export const toolNames = ['read_document', 'parse_attachments', 'search_policy', 'recall_cases', 'check_duplicates', 'calculate_rules', 'request_materials', 'finish_report'];
export const systemPrompt = readFileSync(new URL('./prompts/工具决策-v3.md', import.meta.url), 'utf8').trimEnd();

// 根据已完成的步骤限制工具，避免模型跳过必要检查或提前结束。
export function allowedTools(state) {
  if (!state.documentRead) return ['read_document'];
  const available = [];
  if (!state.attachmentsParsed) available.push('parse_attachments');
  if (!state.policyLoaded) available.push('search_policy');
  if (!state.memoryChecked) available.push('recall_cases');
  if (state.attachmentsParsed && !state.duplicatesChecked) available.push('check_duplicates');
  if (state.policyLoaded && state.attachmentsParsed && !state.rulesCalculated) available.push('calculate_rules');
  if (state.rulesCalculated && state.duplicatesChecked && state.memoryChecked) {
    available.push(state.missingCount > 0 ? 'request_materials' : 'finish_report');
  }
  return available;
}

// 将任务目标、状态、证据摘要和当前合法工具一起交给模型。
export function decisionInput(state, summary = '') {
  return JSON.stringify({ task: '完成当前差旅预审并保留补件进度', state, summary, allowedTools: allowedTools(state) });
}

// 工具白名单和参数由服务端再次校验，不能只依赖提示词。
export function validateDecision(value, state) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 ||
      !allowedTools(state).includes(value.tool) || !value.args || typeof value.args !== 'object' || Array.isArray(value.args)) {
    throw new Error('模型动作不符合当前工具权限或执行条件');
  }
  const keys = Object.keys(value.args);
  if (keys.length && !(value.tool === 'search_policy' && keys.length === 1 && keys[0] === 'query' &&
      typeof value.args.query === 'string' && value.args.query.trim().length > 0 && value.args.query.length <= 160)) {
    throw new Error('工具参数无效，仅制度检索接受简短的查询文本');
  }
  return value;
}
