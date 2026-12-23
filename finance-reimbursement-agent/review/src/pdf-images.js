import { Worker } from 'node:worker_threads';

function invalidPdf(message, code = 'PDF_RENDER_FAILED') {
  return Object.assign(new Error(message), { isAppError: true, code, httpStatus: 422 });
}

export async function pdfImageParts(buffer) {
  const worker = new Worker(new URL('./pdf-render-worker.js', import.meta.url), { workerData: buffer, execArgv: [] });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(invalidPdf('PDF 转图超时，请拆分文件或改用图片')), 20000);
      const failed = () => reject(invalidPdf('无法读取 PDF，请检查文件是否有效或加密'));
      worker.once('error', failed);
      worker.once('exit', failed);
      worker.once('message', ({ images, message, code }) => images ? resolve(images) : reject(invalidPdf(message, code)));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
