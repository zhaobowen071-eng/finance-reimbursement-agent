import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { systemPrompt, decisionInput, allowedTools } from '../decision.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
let child, chain = Promise.resolve();
const waiting = new Map();
const retryPrompt=readFileSync(new URL('../prompts/动作重试-v1.md',import.meta.url),'utf8').trimEnd();
export function modelStatus() {
  const activePath = root + 'agent/model/active.json';
  return { installed: existsSync(root + 'agent/model/base/model.safetensors'),
    active: existsSync(activePath) ? JSON.parse(readFileSync(activePath, 'utf8')) : null, running: !!child };
}
// 复用本地 Python 模型进程，通过逐行 JSON 匹配请求和响应。
function worker() {
  if (child) return child;
  const current = spawn(root + '.venv/bin/python', ['-u', root + 'agent/model/worker.py'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  child = current;
  createInterface({ input: current.stdout }).on('line', line => {
    let result;
    try { result = JSON.parse(line); } catch { return; }
    const pending = waiting.get(result.id);
    if (!pending) return;
    waiting.delete(result.id);
    clearTimeout(pending.timer);
    if (result.error) pending.reject(new Error(result.error)); else pending.resolve(result);
  });
  let errors = '';
  current.stderr.on('data', data => { errors = (errors + data).slice(-2000); });
  const failed = error => {
    if (child !== current) return;
    child = null;
    for (const pending of waiting.values()) { clearTimeout(pending.timer); pending.reject(error); }
    waiting.clear();
  };
  current.on('error', failed);
  current.on('exit', code => failed(new Error('本地模型进程已退出 ' + code + ' ' + errors.slice(-400))));
  return current;
}
// 将推理请求串行排队，避免多个任务同时占用本地模型。
export function infer(messages, maxTokens = 192, choices = null) {
  const job = chain.catch(() => {}).then(() => new Promise((resolve, reject) => {
    const process = worker(), id = randomUUID();
    const timer = setTimeout(() => {
      waiting.delete(id); reject(new Error('本地模型推理超时')); process.kill();
    }, 180000);
    waiting.set(id, { resolve, reject, timer });
    process.stdin.write(JSON.stringify({ id, messages, maxTokens, choices }) + '\n');
  }));
  chain = job;
  return job;
}
export function parseModelJSON(text) {
  if(typeof text!=='string') throw new Error('模型没有返回可用文本');
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  return JSON.parse(cleaned);
}
// 首次生成 JSON 动作；失败后限定为当前合法工具对应的字母。
export async function chooseTool(state, summary, retry=false) {
  if(retry) {
    const options=allowedTools(state);
    const letters=options.map((_,i)=>String.fromCharCode(65+i));
    const choices=Object.fromEntries(letters.map((letter,i)=>[letter,options[i]]));
    const result=await infer([{role:'system',content:retryPrompt},{role:'user',content:JSON.stringify({state,summary,choices})}],1,letters);
    return {...result,decision:{tool:choices[result.text.trim()],args:{}},repaired:true};
  }
  const result = await infer([{ role: 'system', content: systemPrompt }, { role: 'user', content: decisionInput(state, summary) }]);
  return { ...result, decision: parseModelJSON(result.text) };
}
export function stopModel() { child?.kill(); }
