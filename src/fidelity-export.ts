import { existsSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate';
import type { Draft } from './db.js';
import { htmlToParagraphs, redactText } from './export.js';

/**
 * Fidelity export: reuse the ORIGINAL docx as the template and rewrite only the
 * text inside <w:t> nodes. Every style, font, table, header/footer, numbering,
 * section property and image stays byte-identical — only paragraph wording changes.
 *
 * The drafts store the uploaded docx binary in dataDir/imports/... and record its
 * path in draft.source_path, so a faithful round-trip is possible without ever
 * rebuilding the document from scratch.
 */

export interface FidelityReport {
  mode: 'fidelity';
  source: string;
  originalParagraphs: number;
  editedParagraphs: number;
  matched: number;
  appended: number;
  warnings: string[];
}

export interface FidelityResult {
  buffer: Buffer;
  report: FidelityReport;
}

export interface FidelityOptions {
  redact?: boolean;
  redactTerms?: string[];
}

function decodeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+)/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function encodeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function normalize(value: string): string {
  return value.replace(/[\s\u3000]+/g, '');
}

/** Cheap character-bigram Dice coefficient — enough to align reworded paragraphs. */
function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const bigrams = (text: string): Map<string, number> => {
    const counts = new Map<string, number>();
    for (let i = 0; i < text.length - 1; i += 1) {
      const key = text.slice(i, i + 2);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    if (text.length === 1) counts.set(text, 1);
    return counts;
  };
  const left = bigrams(a);
  const right = bigrams(b);
  let overlap = 0;
  let leftTotal = 0;
  let rightTotal = 0;
  for (const count of left.values()) leftTotal += count;
  for (const count of right.values()) rightTotal += count;
  for (const [key, count] of left) overlap += Math.min(count, right.get(key) ?? 0);
  return total(leftTotal, rightTotal, overlap);
}

function total(left: number, right: number, overlap: number): number {
  return left + right === 0 ? 0 : (2 * overlap) / (left + right);
}

interface TextNode {
  start: number;
  end: number;
  openTag: string;
}

interface SourceParagraph {
  start: number;
  end: number;
  text: string;
  textNodes: TextNode[];
}

/** Extract paragraphs and their <w:t> nodes from document.xml, in document order. */
function extractParagraphs(xml: string): SourceParagraph[] {
  const paragraphs: SourceParagraph[] = [];
  const paragraphPattern = /<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
  let paraMatch: RegExpExecArray | null;
  while ((paraMatch = paragraphPattern.exec(xml)) !== null) {
    const block = paraMatch[0];
    const textNodes: TextNode[] = [];
    const textPattern = /<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>/g;
    let textMatch: RegExpExecArray | null;
    while ((textMatch = textPattern.exec(block)) !== null) {
      const full = textMatch[0];
      const closeAt = full.indexOf('>');
      textNodes.push({
        start: textMatch.index,
        end: textMatch.index + full.length,
        openTag: full.slice(0, closeAt + 1),
      });
    }
    const text = textNodes
      .map((node) => decodeXml(block.slice(node.start + node.openTag.length, node.end - '</w:t>'.length)))
      .join('')
      .replace(/\u00a0/g, ' ')
      .trim();
    paragraphs.push({
      start: paraMatch.index,
      end: paraMatch.index + block.length,
      text,
      textNodes,
    });
  }
  return paragraphs;
}

/** Put all new wording into the first run, blank the rest. Layout properties stay untouched. */
function rewriteParagraph(block: string, para: SourceParagraph, newText: string): string {
  if (para.textNodes.length === 0) return block;
  let result = '';
  let cursor = 0;
  for (let index = 0; index < para.textNodes.length; index += 1) {
    const node = para.textNodes[index];
    result += block.slice(cursor, node.start);
    const value = index === 0 ? encodeXml(newText) : '';
    let openTag = node.openTag;
    if (index === 0 && !/xml:space=/.test(openTag)) {
      openTag = openTag.replace(/>$/, ' xml:space="preserve">');
    }
    result += `${openTag}${value}</w:t>`;
    cursor = node.end;
  }
  result += block.slice(cursor);
  return result;
}

/**
 * Monotonic window alignment: edited paragraphs keep document order, so search
 * only near the moving cursor. Handles in-place rewording and small insert/delete.
 */
function alignParagraphs(
  originals: SourceParagraph[],
  edited: string[],
): { map: Map<number, string>; unmatched: string[] } {
  const map = new Map<number, string>();
  const used = new Set<number>();
  const unmatched: string[] = [];
  let cursor = 0;

  // Exact count with no deletion: trust 1:1 order — safest for layout fidelity.
  if (originals.length === edited.length) {
    edited.forEach((text, index) => map.set(index, text));
    return { map, unmatched };
  }

  for (let i = 0; i < edited.length; i += 1) {
    const target = normalize(edited[i]);
    let best = -1;
    let bestScore = 0;
    const start = Math.max(cursor, i - 3);
    const end = Math.min(originals.length, cursor + 8);
    for (let j = start; j < end; j += 1) {
      if (used.has(j)) continue;
      const score = similarity(target, normalize(originals[j].text));
      if (score > bestScore) {
        bestScore = score;
        best = j;
      }
    }
    if (best >= 0 && bestScore >= 0.32) {
      map.set(best, edited[i]);
      used.add(best);
      cursor = best + 1;
    } else {
      unmatched.push(edited[i]);
    }
  }
  return { map, unmatched };
}

function appendParagraphs(xml: string, paragraphs: string[]): string {
  if (paragraphs.length === 0) return xml;
  const additions = paragraphs
    .map((text) => `<w:p><w:r><w:t xml:space="preserve">${encodeXml(text)}</w:t></w:r></w:p>`)
    .join('');
  const sectAt = xml.indexOf('<w:sectPr');
  if (sectAt >= 0) return xml.slice(0, sectAt) + additions + xml.slice(sectAt);
  const bodyEnd = xml.indexOf('</w:body>');
  if (bodyEnd >= 0) return xml.slice(0, bodyEnd) + additions + xml.slice(bodyEnd);
  return xml;
}

/**
 * Build a docx from the source template. Returns null (and lets the caller fall
 * back to the layout-based rebuild) when no usable original docx is available.
 */
export function buildFidelityDocx(
  draft: Draft,
  options: FidelityOptions = {},
): FidelityResult | null {
  const source = draft.source_path?.trim();
  if (!source || extname(source).toLowerCase() !== '.docx' || !existsSync(source)) return null;

  let archive: ReturnType<typeof unzipSync>;
  try {
    archive = unzipSync(new Uint8Array(readFileSync(source)));
  } catch {
    return null;
  }
  const documentEntry = archive['word/document.xml'];
  if (!documentEntry) return null;

  const xml = strFromU8(documentEntry);
  const paragraphs = extractParagraphs(xml);
  const edited = htmlToParagraphs(draft.content).map((text) =>
    options.redact === true ? redactText(text, options.redactTerms ?? []) : text
  );
  const { map, unmatched } = alignParagraphs(paragraphs, edited);

  const warnings: string[] = [];
  if (edited.length === 0) warnings.push('正文为空，未回填任何段落');

  // Rewrite from the tail so earlier offsets stay valid.
  let nextXml = xml;
  const ordered = Array.from(map.entries()).sort((a, b) => b[0] - a[0]);
  for (const [index, text] of ordered) {
    const para = paragraphs[index];
    nextXml = nextXml.slice(0, para.start) + rewriteParagraph(nextXml.slice(para.start, para.end), para, text) + nextXml.slice(para.end);
  }

  const appended = unmatched.length;
  if (appended > 0) {
    nextXml = appendParagraphs(nextXml, unmatched);
    warnings.push(`${appended} 段新增文字已追加到文末（未匹配到原段落，字体用默认样式）`);
  }

  archive['word/document.xml'] = strToU8(nextXml);
  const buffer = Buffer.from(zipSync(archive, { level: 6 }));

  return {
    buffer,
    report: {
      mode: 'fidelity',
      source,
      originalParagraphs: paragraphs.length,
      editedParagraphs: edited.length,
      matched: map.size,
      appended,
      warnings,
    },
  };
}
