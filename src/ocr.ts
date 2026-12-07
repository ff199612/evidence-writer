import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Worker } from 'tesseract.js';

/**
 * Offline OCR backed by tesseract.js with locally installed language packages
 * (chi_sim / chi_tra). No network request is made at runtime: the traineddata
 * ships as npm dependencies, so this works on an air-gapped machine.
 *
 * Workers are created lazily, one per language, and reused across requests;
 * tesseract workers are expensive to spin up (~1-2s) but fast once warm.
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

export type OcrLanguage = 'chi_sim' | 'chi_tra' | 'eng';

const workers = new Map<OcrLanguage, Promise<Worker>>();

/**
 * Pick an OCR language from the document's own text sample. Latin-dominant PDFs
 * (e.g. English annual reports) would otherwise be recognised with a Chinese
 * traineddata and rejected as garbled. Traditional characters take precedence
 * over simplified when both are present.
 */
export function detectOcrLanguage(sample: string): OcrLanguage {
  const text = sample.slice(0, 8_000);
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  if (latin >= 30 && latin >= cjk * 2) return 'eng';
  const traditional = (text.match(/[體國會產權銀買賣東車無為與長門問題號幣櫃證報營業務馬鳥魚頁風飛食首香]/g) ?? []).length;
  if (traditional >= 3) return 'chi_tra';
  return 'chi_sim';
}

export function ocrLanguageAvailable(language: OcrLanguage): boolean {
  try {
    const require = createRequire(import.meta.url);
    require.resolve(`@tesseract.js-data/${language}/package.json`);
    return true;
  } catch {
    return false;
  }
}

function languagePath(language: OcrLanguage): string {
  const require = createRequire(import.meta.url);
  const packagePath = require.resolve(`@tesseract.js-data/${language}/package.json`);
  return join(dirname(packagePath), '4.0.0');
}

async function getWorker(language: OcrLanguage): Promise<Worker> {
  const cached = workers.get(language);
  if (cached) return cached;
  if (!ocrLanguageAvailable(language)) {
    throw new Error(`缺少 ${language} OCR 语言包，请先安装 @tesseract.js-data/${language}`);
  }
  const { createWorker } = await import('tesseract.js');
  const promise = createWorker(language, 1, {
    langPath: languagePath(language),
    // Keep the decompressed traineddata in the OS temp dir instead of cwd.
    cachePath: join(tmpdir(), 'evidence-writer-tessdata'),
    gzip: true,
    logger: () => undefined,
  }).catch((error) => {
    workers.delete(language);
    throw error;
  });
  workers.set(language, promise);
  return promise;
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

export async function recognizeImage(image: string, rect?: OcrRect, language: OcrLanguage = 'chi_sim'): Promise<OcrResult> {
  const worker = await getWorker(language);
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
    language,
  };
}

/** Recognize pre-rendered page bitmaps; returns one result per input image. */
export async function recognizePages(
  images: Array<{ page: number; base64: string }>,
  language: OcrLanguage = 'chi_sim',
): Promise<Array<{ page: number; text: string; confidence: number; language: string }>> {
  const results: Array<{ page: number; text: string; confidence: number; language: string }> = [];
  for (const image of images) {
    const result = await recognizeImage(image.base64, undefined, language);
    results.push({ page: image.page, ...result });
  }
  return results;
}

/** Release the workers; useful for tests and graceful shutdown. */
export async function closeOcr(): Promise<void> {
  const pending = [...workers.values()];
  workers.clear();
  for (const workerPromise of pending) {
    const worker = await workerPromise.catch(() => null);
    if (worker) await worker.terminate();
  }
}
