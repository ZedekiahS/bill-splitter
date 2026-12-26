import { createRequire } from 'node:module';
import { basename, dirname } from 'node:path';

const resolve = createRequire(import.meta.url).resolve;

// Only expose these immutable distribution files, never a directory under node_modules.
export function registerOcrAssets(app) {
  const files = [
    'tesseract.js/dist/tesseract.esm.min.js',
    'tesseract.js/dist/worker.min.js',
    'tesseract.js/dist/tesseract.min.js.LICENSE.txt',
    'tesseract.js/dist/worker.min.js.LICENSE.txt',
    'tesseract.js-core/LICENSE',
    'tesseract.js-core/tesseract-core-lstm.wasm.js',
    'tesseract.js-core/tesseract-core-simd-lstm.wasm.js',
    'tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm.js',
    '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
    '@tesseract.js-data/chi_sim/4.0.0_best_int/chi_sim.traineddata.gz',
  ];
  for (const asset of files) {
    const name = basename(asset);
    app.get('/ocr/7.0.0/' + name, (request, reply) => {
      if (name === 'worker.min.js') {
        // WebAssembly is needed inside the recognizer only. No CDN, blob workers or JS eval.
        reply.header(
          'Content-Security-Policy',
          "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; frame-ancestors 'none'",
        );
      }
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      return reply.sendFile(name, dirname(resolve(asset)));
    });
  }
}
