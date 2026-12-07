import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import type { AppConfig } from './config.js';

export interface PdfBlock {
  bbox: [number, number, number, number];
  text: string;
}

export interface TextQuality {
  readable: boolean;
  readableRatio: number;
  garbledRatio: number;
  commonChars: number;
  rareChars: number;
  totalChars: number;
}

export interface PdfPage {
  page: number;
  text: string;
  blocks: PdfBlock[];
  quality?: TextQuality;
}

export interface PdfImage {
  page: number;
  base64: string;
}

export interface PdfExtraction {
  ok: boolean;
  path: string;
  pageCount: number;
  charCount: number;
  pages: PdfPage[];
  images: PdfImage[];
  text: string;
  quality?: TextQuality;
  error?: string;
}

export interface ExtractPdfOptions {
  /** 1-based page numbers/ranges whose bitmap should be returned for OCR. */
  renderPages?: number[];
}

interface RawExtraction {
  ok?: boolean;
  error?: string;
  path?: string;
  pageCount?: number;
  charCount?: number;
  quality?: TextQuality;
  pages?: Array<{ page?: number; text?: string; quality?: TextQuality; blocks?: Array<{ bbox?: number[]; text?: string }> }>;
  images?: Array<{ page?: number; base64?: string }>;
  text?: string;
}

function resolveExtractorScript(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, '..', 'scripts', 'python', 'extract_pdf.py'),
    join(here, 'scripts', 'python', 'extract_pdf.py'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('extract_pdf.py not found');
}

export function checkPdfExtractor(config: AppConfig): { available: boolean; message: string } {
  if (!existsSync(resolveExtractorScriptSafe() ?? '')) {
    return { available: false, message: 'extract_pdf.py not found' };
  }
  if (config.pdf.pythonPath && !existsSync(config.pdf.pythonPath)) {
    return { available: false, message: `Python not found: ${config.pdf.pythonPath}` };
  }
  return { available: true, message: config.pdf.pythonPath ? `PDF extractor ready (${config.pdf.pythonPath})` : 'PDF extractor ready (python on PATH)' };
}

function resolveExtractorScriptSafe(): string | null {
  try {
    return resolveExtractorScript();
  } catch {
    return null;
  }
}

function formatPageRanges(pages: number[]): string {
  const sorted = [...new Set(pages.filter((page) => Number.isInteger(page) && page > 0))].sort((a, b) => a - b);
  if (sorted.length === 0) return '';
  const parts: string[] = [];
  let start = sorted[0];
  let end = sorted[0];
  for (const page of sorted.slice(1)) {
    if (page === end + 1) {
      end = page;
    } else {
      parts.push(start === end ? String(start) : `${start}-${end}`);
      start = end = page;
    }
  }
  parts.push(start === end ? String(start) : `${start}-${end}`);
  return parts.join(',');
}

export async function extractPdf(config: AppConfig, pdfPath: string, options: ExtractPdfOptions = {}): Promise<PdfExtraction> {
  if (!existsSync(pdfPath)) {
    return { ok: false, path: pdfPath, pageCount: 0, charCount: 0, pages: [], images: [], text: '', error: `PDF not found: ${pdfPath}` };
  }
  const script = resolveExtractorScript();
  const python = config.pdf.pythonPath || 'python';
  const args = [script, pdfPath];
  const ranges = formatPageRanges(options.renderPages ?? []);
  if (ranges) args.push('--render-pages', ranges);

  return new Promise((resolve) => {
    const child = spawn(python, args, { windowsHide: true, shell: false });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: PdfExtraction) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, path: pdfPath, pageCount: 0, charCount: 0, pages: [], images: [], text: '', error:`PDF extraction timed out after ${config.pdf.timeoutMs}ms` });
    }, config.pdf.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timer);
      finish({ ok: false, path: pdfPath, pageCount: 0, charCount: 0, pages: [], images: [], text: '', error:`spawn error: ${error.message}` });
    });
    child.on('close', () => {
      clearTimeout(timer);
      let raw: RawExtraction;
      try {
        raw = JSON.parse(stdout.trim()) as RawExtraction;
      } catch {
        finish({ ok: false, path: pdfPath, pageCount: 0, charCount: 0, pages: [], images: [], text: '', error:`invalid extractor output: ${stdout.slice(0, 200)} | stderr: ${stderr.slice(0, 200)}` });
        return;
      }
      if (!raw.ok) {
        finish({ ok: false, path: pdfPath, pageCount: 0, charCount: 0, pages: [], images: [], text: '', error:raw.error ?? 'unknown extraction error' });
        return;
      }
      const pages: PdfPage[] = (raw.pages ?? []).map((p) => ({
        page: Number(p.page ?? 1),
        text: String(p.text ?? ''),
        quality: p.quality,
        blocks: (p.blocks ?? []).map((b) => ({
          bbox: (b.bbox ?? [0, 0, 0, 0]).map(Number) as [number, number, number, number],
          text: String(b.text ?? ''),
        })),
      }));
      const images: PdfImage[] = (raw.images ?? []).map((image) => ({
        page: Number(image.page ?? 1),
        base64: String(image.base64 ?? ''),
      })).filter((image) => image.base64.length > 0);
      finish({
        ok: true,
        path: String(raw.path ?? pdfPath),
        pageCount: Number(raw.pageCount ?? pages.length),
        charCount: Number(raw.charCount ?? 0),
        quality: raw.quality,
        pages,
        images,
        text: String(raw.text ?? ''),
      });
    });
  });
}
