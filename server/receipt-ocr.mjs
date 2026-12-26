import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HttpError } from './auth.mjs';
import { parseReceipt, receiptLines } from '../public/scripts/receipt-parser.mjs';

export { parseReceipt, receiptLines };

const worker = fileURLToPath(new URL('./windows-ocr.ps1', import.meta.url));
let running = 0;

export async function recognizeLocalReceipt({ photo, currency }) {
  if (running >= 2) throw new HttpError(429, '本机正在识别其他小票，请稍后重试。');
  running++;
  try {
    const words = await new Promise((resolve, reject) => {
      const job = execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', worker],
        { timeout: 20000, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          if (error) {
            if (error.code === 21)
              return reject(new HttpError(422, '图片无法解码或尺寸过大，请裁剪后重试。'));
            return reject(new HttpError(503, '本机 OCR 不可用，请确认 Windows 已安装英文 OCR。'));
          }
          try {
            resolve(JSON.parse(stdout));
          } catch {
            reject(new HttpError(502, '本机 OCR 未返回识别结果。'));
          }
        },
      );
      job.stdin.on('error', reject);
      job.stdin.end(photo.data);
    });
    return parseReceipt(receiptLines(words), currency);
  } catch (error) {
    if (error.code === 'not_recognized') throw new HttpError(422, error.message, error.code);
    throw error;
  } finally {
    running--;
  }
}
