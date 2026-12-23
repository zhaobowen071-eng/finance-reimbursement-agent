import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pdfImageParts } from '../../review/src/pdf-images.js';
import { infer, parseModelJSON } from '../model/client.js';

const execute = promisify(execFile);
const extractionPrompt = readFileSync(new URL('../prompts/票据提取-v1.md', import.meta.url), 'utf8').trimEnd();
// PDF 先转成图片，再逐页调用 Apple Vision；文本文件直接读取。
export async function recognize(bytes, mime) {
  if (mime === 'text/plain') return { engine: 'UTF-8文本', text: bytes.toString('utf8').slice(0, 24000), pages: [] };
  const folder = await mkdtemp(join(tmpdir(), 'finance-agent-ocr-'));
  try {
    const images = mime === 'application/pdf' ? await pdfImageParts(bytes) : [bytes];
    const pages = [];
    for (const [index, image] of images.entries()) {
      const path = join(folder, `page-${index}.png`);
      const data = Buffer.isBuffer(image) ? image : Buffer.from(image.image_url.url.split(',')[1], 'base64');
      await writeFile(path, data);
      const { stdout } = await execute(fileURLToPath(new URL('./recognize', import.meta.url)), [path], { timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
      pages.push({ page: index + 1, ...JSON.parse(stdout) });
    }
    return { engine: 'Apple Vision', pages, text: pages.flatMap(p => p.lines.map(l => l.text)).join('\n').slice(0, 24000) };
  } finally { await rm(folder, { recursive: true, force: true }); }
}
// 将 OCR 文字交给模型提取结构化字段，结果仍需用户核对。
export async function extractFields(text) {
  // An empty invoice template can contain every field label without any numeric evidence.
  if (!/\p{Nd}/u.test(text.normalize('NFKC'))) return {};
  const response = await infer([
    { role: 'system', content: extractionPrompt },
    { role: 'user', content: text.slice(0, 6000) }
  ], 256);
  const fields = parseModelJSON(response.text);
  if (fields?.multipleReceipts === true) throw new Error('同一材料疑似包含多张票据，请拆分后上传');
  const clean = {};
  for (const key of ['invoiceNo', 'merchant', 'buyer', 'date', 'currency']) {
    if (typeof fields?.[key] === 'string') clean[key] = fields[key].slice(0, 200);
  }
  if (Number.isSafeInteger(fields?.amountCents) && fields.amountCents >= 0) clean.amountCents = fields.amountCents;
  return clean;
}
