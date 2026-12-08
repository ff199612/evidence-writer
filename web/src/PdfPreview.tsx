import { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import workerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerSrc;

interface PdfBlock {
  bbox: [number, number, number, number];
  text: string;
}

interface PageMap {
  page: number;
  offsetStart: number;
  offsetEnd: number;
  text: string;
  blocks: PdfBlock[];
}

interface PdfMap {
  ok: boolean;
  docId: number;
  pageCount: number;
  pages: PageMap[];
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PdfPreviewProps {
  docId: number;
  page: number;
  path?: string;
  quote?: string;
  offsetStart?: number;
  offsetEnd?: number;
  onClose: () => void;
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[.,;:!?，。；：！？、""''「」『』()（）\[\]【】—\-_]/g, '');
}

function boxFromBbox(bbox: [number, number, number, number], scale: number): Box {
  return {
    x: bbox[0] * scale,
    y: bbox[1] * scale,
    w: (bbox[2] - bbox[0]) * scale,
    h: (bbox[3] - bbox[1]) * scale,
  };
}

export default function PdfPreview({ docId, page, path, quote, offsetStart, offsetEnd, onClose }: PdfPreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [pdf, setPdf] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [map, setMap] = useState<PdfMap | null>(null);
  const [currentPage, setCurrentPage] = useState(Math.max(1, page));
  const [boxes, setBoxes] = useState<Box[]>([]);
  const [scale, setScale] = useState(1.4);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    setPdf(null);
    setMap(null);

    (async () => {
      try {
        const [mapResponse, pdfResponse] = await Promise.all([
          fetch(`/api/pdf-map/${docId}`),
          fetch(`/api/pdf/${docId}`),
        ]);
        if (!mapResponse.ok || !pdfResponse.ok) throw new Error('无法读取 PDF 或页内坐标映射');
        const pageMap = await mapResponse.json() as PdfMap;
        if (cancelled) return;
        setMap(pageMap);

        const target = normalize(quote ?? '');
        if (target.length >= 8) {
          const found = pageMap.pages.find((entry) => normalize(entry.text).includes(target.slice(0, Math.min(60, target.length))));
          if (found && found.page !== currentPage) setCurrentPage(found.page);
        }

        const bytes = new Uint8Array(await pdfResponse.arrayBuffer());
        const document = await pdfjsLib.getDocument({ data: bytes }).promise;
        if (cancelled) { await document.destroy(); return; }
        setPdf(document);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
    // Reload only when the document changes; page navigation is handled locally.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docId]);

  useEffect(() => {
    if (!pdf || !canvasRef.current || !wrapRef.current) return;
    let cancelled = false;
    const targetPage = Math.min(Math.max(currentPage, 1), pdf.numPages);

    (async () => {
      try {
        const page = await pdf.getPage(targetPage);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        const available = wrapRef.current?.clientWidth ?? 800;
        const fitted = Math.min(2.2, Math.max(0.6, (available - 32) / base.width));
        setScale(fitted);
        const viewport = page.getViewport({ scale: fitted });
        const canvas = canvasRef.current!;
        const context = canvas.getContext('2d');
        if (!context) return;
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        await page.render({ canvasContext: context, viewport }).promise;
        if (cancelled) return;

        const pageMap = map?.pages.find((entry) => entry.page === targetPage);
        if (!pageMap) { setBoxes([]); return; }

        // Candidate needles, best first: the offset-derived slice of the authoritative
        // page text, then the stored quote. When offsets disagree (legacy documents),
        // the sliced text is garbage — never let it silently delete a valid quote.
        const needles: string[] = [];
        if (typeof offsetStart === 'number' && typeof offsetEnd === 'number' && offsetEnd > offsetStart) {
          const localStart = Math.max(0, offsetStart - pageMap.offsetStart);
          const localEnd = Math.min(pageMap.text.length, offsetEnd - pageMap.offsetStart);
          if (localEnd > localStart) {
            const sliced = pageMap.text.slice(localStart, localEnd).trim();
            if (sliced.length >= 6) needles.push(sliced);
          }
        }
        if (quote && quote.trim().length >= 6) needles.push(quote.trim());

        const blocks = pageMap.blocks ?? [];
        let matched: Box[] = [];
        for (const needle of needles) {
          const normalizedNeedle = normalize(needle).slice(0, 120);
          if (normalizedNeedle.length < 6) continue;
          for (const block of blocks) {
            const blockText = normalize(block.text);
            if (blockText.includes(normalizedNeedle) || normalizedNeedle.includes(blockText.slice(0, Math.min(80, blockText.length)))) {
              matched.push(boxFromBbox(block.bbox, fitted));
            }
          }
          if (matched.length > 0) break;
        }
        const normalizedNeedle = needles.length > 0 ? normalize(needles[0]).slice(0, 120) : '';
        if (matched.length === 0) {
          const textContent = await page.getTextContent();
          const items = textContent.items.filter((item) => 'str' in item) as Array<{
            str: string; width: number; height: number; transform: number[];
          }>;
          let joined = '';
          items.forEach((item) => {
            joined += item.str;
            joined += ' ';
          });
          const normalizedJoined = normalize(joined);
          const position = normalizedNeedle ? normalizedJoined.indexOf(normalizedNeedle) : -1;
          if (position >= 0) {
            // Normalization removes characters, so locate by proportional position across items.
            const ratio = position / Math.max(1, normalizedJoined.length);
            const startIndex = Math.floor(ratio * items.length);
            const item = items[Math.min(startIndex, items.length - 1)];
            if (item) {
              const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
              matched.push({
                x,
                y: y - item.height * fitted,
                w: Math.max(80, item.width * fitted * 3),
                h: item.height * fitted * 1.5,
              });
            }
          }
        }
        setBoxes(matched.slice(0, 12));
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();

    return () => { cancelled = true; };
  }, [pdf, map, currentPage, quote, offsetStart, offsetEnd]);

  const pageCount = pdf?.numPages ?? map?.pageCount ?? 1;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal pdf-modal" onClick={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <div>
            <span className="eyebrow">SOURCE · PAGE {currentPage} / {pageCount}</span>
            <h3>{path?.split(/[\\/]/).pop() ?? '原文'}{boxes.length ? ` · 已高亮 ${boxes.length} 处` : ''}</h3>
          </div>
          <div className="modal-actions">
            <button type="button" className="action-btn small subtle" disabled={currentPage <= 1} onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}>上一页</button>
            <button type="button" className="action-btn small subtle" disabled={currentPage >= pageCount} onClick={() => setCurrentPage((p) => Math.min(pageCount, p + 1))}>下一页</button>
            <a className="action-btn small subtle" href={`/api/pdf/${docId}#page=${currentPage}`} target="_blank" rel="noreferrer">新标签打开</a>
            <button type="button" className="action-btn small" onClick={onClose}>关闭</button>
          </div>
        </div>
        <div className="pdf-viewport" ref={wrapRef}>
          {loading && <div className="pdf-overlay">正在解析 PDF…</div>}
          {error && <div className="pdf-overlay error">解析失败：{error}</div>}
          <div className="pdf-page-wrap">
            <canvas ref={canvasRef} />
            {boxes.map((box, index) => (
              <div
                key={index}
                className="pdf-highlight"
                style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
