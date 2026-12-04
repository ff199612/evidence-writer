import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import type { AppConfig } from './config.js';

export interface PdfBlock {
  bbox: [number, number, number, number];
  text: string;
}

export interface PdfPage {
  page: number;
  text: string;
  blocks: PdfBlock[];
}

export interface PdfExtraction {
  ok: boolean;
  path: string;
  pageCount: number;
  charCount: number;
  pages: PdfPage[];
  text: string;
  error?: string;
}

interface RawExtraction {
  ok?: boolean;
  error?: string;
  path?: string;
  pageCount?: number;
  charCount?: number;
  pages?: Array<{ page?: number; text?: string; blocks?: Array<{ bbox?: number[]; text?: string }> }>;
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

export async function extractPdf(config: AppConfig, pdfPath: string): Promise<PdfExtraction> {
  if (!existsSync(pdfPath)) {
    return { ok: false, path: pdfPath, pageCount: 0, charCount: 0, pages: [], text: '', error: `PDF not found: ${pdfPath}` };
  }
  const script = resolveExtractorScript();
  const python = config.pdf.pythonPath || 'python';

  return new Promise((resolve) => {
    const child = spawn(python, [script, pdfPath], { windowsHide: true, shell: false });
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
      finish({ ok: false, path: pdfPath, pageCount: 0, charCount: 0, pages: [], text: '', error: `PDF extraction timed out after ${config.pdf.timeoutMs}ms` });
    }, config.pdf.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timer);
      finish({ ok: false, path: pdfPath, pageCount: 0, charCount: 0, pages: [], text: '', error: `spawn error: ${error.message}` });
    });
    child.on('close', () => {
      clearTimeout(timer);
      let raw: RawExtraction;
      try {
        raw = JSON.parse(stdout.trim()) as RawExtraction;
      } catch {
        finish({ ok: false, path: pdfPath, pageCount: 0, charCount: 0, pages: [], text: '', error: `invalid extractor output: ${stdout.slice(0, 200)} | stderr: ${stderr.slice(0, 200)}` });
        return;
      }
      if (!raw.ok) {
        finish({ ok: false, path: pdfPath, pageCount: 0, charCount: 0, pages: [], text: '', error: raw.error ?? 'unknown extraction error' });
        return;
      }
      const pages: PdfPage[] = (raw.pages ?? []).map((p) => ({
        page: Number(p.page ?? 1),
        text: String(p.text ?? ''),
        blocks: (p.blocks ?? []).map((b) => ({
          bbox: (b.bbox ?? [0, 0, 0, 0]).map(Number) as [number, number, number, number],
          text: String(b.text ?? ''),
        })),
      }));
      finish({
        ok: true,
        path: String(raw.path ?? pdfPath),
        pageCount: Number(raw.pageCount ?? pages.length),
        charCount: Number(raw.charCount ?? 0),
        pages,
        text: String(raw.text ?? ''),
      });
    });
  });
}
