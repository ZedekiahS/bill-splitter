import { receiptLines, parseReceipt } from './receipt-parser.mjs';

const root = '/ocr/7.0.0/';
const loadError = '无法加载本机识别资源，请检查网络后重试。';

async function photoCanvas(file) {
  if (!/^image\/(?:jpeg|png|webp|hei[cf])$/.test(file.type))
    throw new Error('请拍照或选择 JPG、PNG、WebP 图片。');
  const invalid = '图片无法解码或尺寸过大，请裁剪后重试。';
  if (!file.size || file.size > 20 * 1024 * 1024) throw new Error(invalid);
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(invalid);
  });
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    if (!canvas.width || !canvas.height) throw new Error(invalid);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return ctx;
  } finally {
    bitmap.close();
  }
}

// Match Windows OCR's leading-glyph sample. A leading 2 alone is never proof of £.
function prefixPixels(ctx, x, y, h) {
  const side = Math.min(48, h);
  const pixels = ctx.getImageData(x, y, h, h).data;
  return Uint8Array.from({ length: side * side }, (_, i) => {
    const row = Math.floor((Math.floor(i / side) * h) / side);
    const col = Math.floor(((i % side) * h) / side);
    return pixels[(row * h + col) * 4 + 1];
  });
}

function wordsFrom(blocks, ctx) {
  const words = [];
  for (const block of blocks || [])
    for (const paragraph of block.paragraphs)
      for (const line of paragraph.lines)
        for (const { text, bbox } of line.words) {
          const { x0: x, y0: y, y1 } = bbox,
            h = y1 - y;
          if (!text || h <= 0) continue;
          const prefix = /^[2E€]\d/i.test(text) ? prefixPixels(ctx, x, y, h) : undefined;
          words.push({ text, x, y, h, prefix });
        }
  return words;
}

export async function recognizeBrowserReceipt(
  file,
  { currency, language = 'eng', signal, onProgress = () => {} },
) {
  if (!globalThis.Worker || !globalThis.WebAssembly || !globalThis.createImageBitmap)
    throw new Error('此浏览器不支持本机识别，请更换浏览器或手动填写。');
  signal?.throwIfAborted();
  const ctx = await photoCanvas(file);
  let worker,
    timer,
    cancel,
    workerFailed,
    finished = false;
  const stop = new Promise((_, reject) => {
    // Worker-side language download errors can arrive before createWorker resolves.
    workerFailed = () => reject(new Error(loadError));
    cancel = () => reject(new DOMException('Cancelled', 'AbortError'));
    timer = setTimeout(() => reject(new Error('小票识别超时，请裁剪金额区域后重试。')), 90000);
    signal?.addEventListener('abort', cancel, { once: true });
  });
  async function scan() {
    signal?.throwIfAborted();
    onProgress(0);
    const { default: ocr } = await import(root + 'tesseract.esm.min.js').catch(() => {
      throw new Error(loadError);
    });
    if (finished) return;
    const engine = await ocr
      .createWorker(language === 'eng+chi_sim' ? language : 'eng', ocr.OEM.LSTM_ONLY, {
        workerPath: root + 'worker.min.js',
        workerBlobURL: false,
        corePath: root,
        langPath: root,
        cachePath: root,
        logger({ status, progress }) {
          if (!finished && status === 'recognizing text') onProgress(progress);
        },
        errorHandler: workerFailed,
      })
      .catch(() => {
        throw new Error(loadError);
      });
    if (finished) return engine.terminate();
    worker = engine;
    // A large final total on its own line can disappear in single-block mode.
    // Reassemble the receipt columns from sparse word boxes instead.
    await worker.setParameters({
      tessedit_pageseg_mode: ocr.PSM.SPARSE_TEXT,
      user_defined_dpi: '300',
    });
    if (finished) return;
    const { data } = await worker
      .recognize(ctx.canvas, {}, { blocks: true, text: false })
      .catch(() => {
        throw new Error('小票识别暂时不可用，请稍后重试或手动填写。');
      });
    return parseReceipt(receiptLines(wordsFrom(data.blocks, ctx)), currency);
  }
  try {
    return await Promise.race([scan(), stop]);
  } finally {
    finished = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    await worker?.terminate();
    ctx.canvas.width = 0;
  }
}
