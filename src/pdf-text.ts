import type { TextQuality } from './pdf.js';

const COMMON_PUNCTUATION = new Set('，。！？；：、（）《》【】“”‘’—…·.,;:!?()[]{}<>"\'/-_+=@#$%&~`\u3000');

/** Same conservative heuristic as scripts/python/extract_pdf.py. */
export function assessTextQuality(text: string): TextQuality {
  const sample = text.slice(0, 20_000);
  const counted = [...sample].filter((char) => !/\s/.test(char));
  let common = 0;
  for (const char of counted) {
    const code = char.codePointAt(0) ?? 0;
    const isCommon = /^[\x00-\x7F]$/.test(char)
      || (code >= 0x4E00 && code <= 0x9FFF)
      || (code >= 0x3040 && code <= 0x30FF)
      || (code >= 0xAC00 && code <= 0xD7AF)
      || COMMON_PUNCTUATION.has(char)
      || (code >= 0x3000 && code <= 0x303F);
    if (isCommon) common += 1;
  }
  // Broken CMaps are often rendered as runs of middle dots; normal prose uses
  // this punctuation sparingly, so treat a dense run as garbage as well.
  const middleDots = counted.filter((char) => char === '·' || char === '•').length;
  if (counted.length && middleDots / counted.length > 0.1) {
    common -= middleDots;
  }
  const total = counted.length;
  const readableRatio = total ? common / total : 0;
  const garbledRatio = total ? (total - common) / total : 0;
  return {
    readable: total >= 20 && readableRatio >= 0.5 && garbledRatio <= 0.3,
    readableRatio: Number(readableRatio.toFixed(4)),
    garbledRatio: Number(garbledRatio.toFixed(4)),
    commonChars: common,
    rareChars: total - common,
    totalChars: total,
  };
}

const NOISE_LINE = /^(?:\[PAGE\s*\d+\]|\d{1,4}|[.．·…\s]{4,}|.*[.．·…]{4,}\s*\d{1,4})$/;
const SENTENCE_END = /[。！？!?；;：:）)\]】》”]$/;
const NEW_ITEM = /^(?:第[一二三四五六七八九十百\d]+[章节条款篇部]|[一二三四五六七八九十百]+[、.．]|\d+(?:\.\d+){0,3}[\s、.]|(?:Chapter|Section|Part)\s+[IVXLCDM\d]+|[-•*]\s|#{1,6}\s)/;
const HEADING_LINE = /^(?:第[一二三四五六七八九十百\d]+[章节篇部][^\n]{0,100}|(?:Chapter|Section|Part)\s+[IVXLCDM\d]+[^\n]{0,100}|[A-Z][A-Z\s]{4,60})$/;

/** Rebuild paragraphs from PDF hard-wrapped lines; page-specific, so offsets stay stable. */
export function normalizePdfPageText(raw: string): string {
  const lines = raw.replace(/\r/g, '').split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !NOISE_LINE.test(line));
  if (lines.length === 0) return '';

  const paragraphs: string[] = [];
  let buffer = '';
  const flush = () => {
    if (buffer.trim()) paragraphs.push(buffer.trim());
    buffer = '';
  };

  for (const line of lines) {
    if (HEADING_LINE.test(line)) {
      flush();
      paragraphs.push(line);
      continue;
    }
    if (!buffer) {
      buffer = line;
      if (SENTENCE_END.test(line)) flush();
      continue;
    }
    if (NEW_ITEM.test(line)) {
      flush();
      buffer = line;
      if (SENTENCE_END.test(line)) flush();
      continue;
    }
    const joiner = /[A-Za-z0-9]$/.test(buffer) && /^[A-Za-z0-9]/.test(line) ? ' ' : '';
    buffer += joiner + line;
    if (SENTENCE_END.test(line)) flush();
  }
  flush();
  return paragraphs.join('\n\n');
}
