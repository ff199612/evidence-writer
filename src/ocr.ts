import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Worker } from 'tesseract.js';

/**
 * Offline OCR backed by tesseract.js with a locally installed chi_sim language
 * package. No network request is made at runtime: the traineddata ships as an
 * npm dependency, so this works on an air-gapped machine.
 *
 * The worker is created lazily and reused across requests; tesseract workers
 * are expensive to spin up (~1-2s) but fast once warm (~300ms/page).
 */

export interface OcrRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface OcrResult {
  text: string;
  confidence: number;
  language: string;
}

let workerPromise: Promise<Worker> | null = null;

function languagePath(): string {
  const require = createRequire(import.meta.url);
  const packagePath = require.resolve('@tesseract.js-data/chi_sim/package.json');
  return join(dirname(packagePath), '4.0.0');
}

async function getWorker(): Promise<Worker> {
  if (!workerPromise) {
    const { createWorker } = await import('tesseract.js');
    workerPromise = createWorker('chi_sim', 1, {
      langPath: languagePath(),
      // Keep the decompressed traineddata in the OS temp dir instead of cwd.
      cachePath: join(tmpdir(), 'evidence-writer-tessdata'),
      gzip: true,
      logger: () => undefined,
    }).catch((error) => {
      workerPromise = null;
      throw error;
    });
  }
  return workerPromise;
}

function normalizeBase64(image: string): string {
  const match = /^data:image\/[\w+.-]+;base64,(.*)$/s.exec(image);
  return match ? match[1] : image.replace(/\s/g, '');
}

/** Decode a data URL or raw base64 image and crop it if a rect was supplied. */
function decodeImage(image: string): Buffer {
  const base64 = normalizeBase64(image);
  if (!base64 || !/^[A-Za-z0-9+/=]+$/.test(base64)) {
    throw new Error('图片数据格式无效，请传入 base64 或 data URL');
  }
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length < 32) throw new Error('图片数据过小');
  if (buffer.length > 24 * 1024 * 1024) throw new Error('图片超过 24MB 上限');
  return buffer;
}

export async function recognizeImage(image: string, rect?: OcrRect): Promise<OcrResult> {
  const worker = await getWorker();
  const buffer = decodeImage(image);
  const options = rect && rect.w > 0 && rect.h > 0
    ? {
        rectangle: {
          left: Math.max(0, Math.round(rect.x)),
          top: Math.max(0, Math.round(rect.y)),
          width: Math.max(1, Math.round(rect.w)),
          height: Math.max(1, Math.round(rect.h)),
        },
      }
    : {};
  const { data } = await worker.recognize(buffer, options);
  return {
    text: (data.text ?? '').trim(),
    confidence: Math.round((data.confidence ?? 0) * 10) / 10,
    language: 'chi_sim+eng',
  };
}

/** Release the worker; useful for tests and graceful shutdown. */
export async function closeOcr(): Promise<void> {
  if (!workerPromise) return;
  const worker = await workerPromise.catch(() => null);
  workerPromise = null;
  if (worker) await worker.terminate();
}
