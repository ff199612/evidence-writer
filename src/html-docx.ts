import {
  AlignmentType,
  BorderStyle,
  ExternalHyperlink,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  LineRuleType,
  TextRun,
  WidthType,
  type ParagraphChild,
} from 'docx';

/**
 * Structural HTML → DOCX block conversion for the Tiptap editor output.
 * The legacy export flattened every tag into plain text, which silently dropped
 * tables and hyperlinks. This parser keeps a minimal DOM tree so those blocks
 * survive into Word. No third-party DOM dependency: Tiptap emits predictable HTML.
 */

interface HtmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: Array<HtmlNode | string>;
}

interface InlineStyle {
  bold?: boolean;
  italics?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  highlight?: boolean;
  href?: string;
  math?: boolean;
}

interface TextChunk {
  text: string;
  style: InlineStyle;
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'col']);
const SAFE_LINK = /^(https?:|mailto:)/i;

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_all, code: string) => {
      const value = Number(code);
      return Number.isInteger(value) && value > 0 && value <= 0x10ffff
        ? String.fromCodePoint(value)
        : _all;
    })
    .replace(/&amp;/gi, '&');
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([:\w-]+)\s*=\s*"([^"]*)"|([:\w-]+)\s*=\s*'([^']*)'/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw))) {
    const key = (match[1] ?? match[3]).toLowerCase();
    attrs[key] = decodeEntities(match[2] ?? match[4]);
  }
  return attrs;
}

/** Tolerant tokenizer/stack parser. Unknown or malformed tags are flattened, never fatal. */
export function parseHtmlFragments(html: string): Array<HtmlNode | string> {
  const root: HtmlNode = { tag: '#root', attrs: {}, children: [] };
  const stack: HtmlNode[] = [root];
  const tokenRe = /<!--[\s\S]*?-->|<\s*(\/?)\s*([a-zA-Z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html))) {
    if (match[0].startsWith('<!--')) continue;
    if (match[5] !== undefined) {
      const text = decodeEntities(match[5]);
      if (text) stack[stack.length - 1].children.push(text);
      continue;
    }
    const closing = match[1] === '/';
    const tag = match[2].toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const node: HtmlNode = { tag, attrs: parseAttrs(match[3]), children: [] };
    stack[stack.length - 1].children.push(node);
    if (match[4] !== '/' && !VOID_TAGS.has(tag)) stack.push(node);
  }
  return root.children;
}

function inlineChunks(nodes: Array<HtmlNode | string>, style: InlineStyle = {}): TextChunk[] {
  const chunks: TextChunk[] = [];
  for (const node of nodes) {
    if (typeof node === 'string') {
      if (node) chunks.push({ text: node, style });
      continue;
    }
    const tag = node.tag;
    if (tag === 'br') {
      chunks.push({ text: '\n', style });
    } else if (tag === 'a') {
      const href = node.attrs.href ?? '';
      chunks.push(...inlineChunks(node.children, {
        ...style,
        href: SAFE_LINK.test(href) ? href : undefined,
      }));
    } else if (tag === 'strong' || tag === 'b') {
      chunks.push(...inlineChunks(node.children, { ...style, bold: true }));
    } else if (tag === 'em' || tag === 'i') {
      chunks.push(...inlineChunks(node.children, { ...style, italics: true }));
    } else if (tag === 'u') {
      chunks.push(...inlineChunks(node.children, { ...style, underline: true }));
    } else if (tag === 's' || tag === 'del') {
      chunks.push(...inlineChunks(node.children, { ...style, strike: true }));
    } else if (tag === 'mark') {
      chunks.push(...inlineChunks(node.children, { ...style, highlight: true }));
    } else if (tag === 'code') {
      chunks.push(...inlineChunks(node.children, { ...style, code: true }));
    } else if (tag === 'span' && node.attrs['data-latex']) {
      chunks.push({ text: `$${node.attrs['data-latex']}$`, style: { ...style, math: true } });
    } else if (tag === 'span' && 'data-evidence-ref' in node.attrs) {
      // Citation markers stay as visible text; verification still happens server-side.
      chunks.push(...inlineChunks(node.children, { ...style, code: true }));
    } else {
      chunks.push(...inlineChunks(node.children, style));
    }
  }
  return chunks;
}

function textRun(chunk: TextChunk, font: string, size: number): TextRun {
  const { style } = chunk;
  return new TextRun({
    text: chunk.text,
    font: style.code || style.math ? 'Consolas' : font,
    size: style.code || style.math ? Math.max(18, size - 4) : size,
    bold: style.bold,
    italics: style.italics,
    underline: style.underline ? {} : undefined,
    strike: style.strike,
    shading: style.highlight ? { fill: 'FFF2A8' } : undefined,
  });
}

function chunkChildren(chunks: TextChunk[], font: string, size: number): ParagraphChild[] {
  if (chunks.length === 0) return [new TextRun({ text: '', font, size })];
  return chunks.map((chunk) => {
    const run = textRun(chunk, font, size);
    return chunk.style.href
      ? new ExternalHyperlink({ children: [run], link: chunk.style.href })
      : run;
  });
}

const BODY_FONT = '仿宋_GB2312';
const BODY_SIZE = 32;
const TABLE_FONT = '仿宋_GB2312';
const TABLE_SIZE = 22;
const HEAD_FONT = '黑体';

function bodyParagraph(chunks: TextChunk[], options: {
  font?: string; size?: number; indent?: boolean; heading?: boolean; center?: boolean;
} = {}): Paragraph {
  const font = options.font ?? BODY_FONT;
  const size = options.size ?? BODY_SIZE;
  return new Paragraph({
    alignment: options.center ? AlignmentType.CENTER : AlignmentType.JUSTIFIED,
    spacing: {
      line: 560,
      lineRule: LineRuleType.EXACT,
      before: options.heading ? 160 : 0,
      after: options.heading ? 80 : 0,
    },
    indent: options.indent === false ? undefined : { firstLine: 640 },
    children: chunkChildren(chunks, font, size),
  });
}

function collectRows(nodes: Array<HtmlNode | string>, rows: HtmlNode[]): void {
  for (const node of nodes) {
    if (typeof node === 'string') continue;
    if (node.tag === 'tr') rows.push(node);
    else collectRows(node.children, rows);
  }
}

function tableFromNode(node: HtmlNode): Table {
  const sourceRows: HtmlNode[] = [];
  collectRows(node.children, sourceRows);
  const rows = sourceRows.map((row, rowIndex) => {
    const cells: TableCell[] = [];
    for (const child of row.children) {
      if (typeof child === 'string' || (child.tag !== 'th' && child.tag !== 'td')) continue;
      const header = child.tag === 'th';
      const chunks = inlineChunks(child.children);
      const paragraphs = chunks.length > 0
        ? [bodyParagraph(chunks, { font: header ? HEAD_FONT : TABLE_FONT, size: TABLE_SIZE, indent: false, center: header })]
        : [bodyParagraph([], { font: TABLE_FONT, size: TABLE_SIZE, indent: false })];
      cells.push(new TableCell({
        children: paragraphs,
        shading: header ? { fill: 'F2F2F2' } : undefined,
        margins: { top: 60, bottom: 60, left: 100, right: 100 },
      }));
    }
    if (cells.length === 0) {
      cells.push(new TableCell({ children: [bodyParagraph([], { indent: false })] }));
    }
    return new TableRow({ children: cells, tableHeader: rowIndex === 0 });
  });
  if (rows.length === 0) {
    rows.push(new TableRow({ children: [new TableCell({ children: [bodyParagraph([], { indent: false })] })] }));
  }
  return new Table({
    rows,
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: '666666' },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: '666666' },
      left: { style: BorderStyle.SINGLE, size: 4, color: '666666' },
      right: { style: BorderStyle.SINGLE, size: 4, color: '666666' },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: '999999' },
      insideVertical: { style: BorderStyle.SINGLE, size: 4, color: '999999' },
    },
  });
}

/** Convert editor HTML into top-level DOCX children, preserving tables and hyperlinks. */
export function htmlToDocxChildren(html: string): Array<Paragraph | Table> {
  const blocks: Array<Paragraph | Table> = [];
  const walk = (nodes: Array<HtmlNode | string>): void => {
    let pending: Array<HtmlNode | string> = [];
    const flush = (): void => {
      if (pending.length === 0) return;
      blocks.push(bodyParagraph(inlineChunks(pending)));
      pending = [];
    };
    for (const node of nodes) {
      if (typeof node === 'string') {
        pending.push(node);
        continue;
      }
      switch (node.tag) {
        case 'p':
          flush();
          blocks.push(bodyParagraph(inlineChunks(node.children)));
          break;
        case 'h1':
        case 'h2':
        case 'h3':
          flush();
          blocks.push(bodyParagraph(inlineChunks(node.children), {
            font: HEAD_FONT, size: node.tag === 'h1' ? 44 : node.tag === 'h2' ? 36 : 32,
            heading: true, indent: false, center: node.tag === 'h1',
          }));
          break;
        case 'blockquote':
          flush();
          for (const child of node.children) {
            if (typeof child === 'string') {
              if (child.trim()) blocks.push(bodyParagraph(inlineChunks([child]), { font: '楷体_GB2312', size: 28 }));
            } else {
              blocks.push(bodyParagraph(inlineChunks(child.children), { font: '楷体_GB2312', size: 28 }));
            }
          }
          break;
        case 'ul':
        case 'ol': {
          flush();
          let index = 0;
          for (const child of node.children) {
            if (typeof child === 'string' || child.tag !== 'li') continue;
            index += 1;
            const marker = node.tag === 'ol' ? `${index}. ` : '· ';
            blocks.push(bodyParagraph(
              [{ text: marker, style: {} }, ...inlineChunks(child.children)],
              { indent: false }
            ));
          }
          break;
        }
        case 'pre':
          flush();
          blocks.push(bodyParagraph(inlineChunks(node.children), { font: 'Consolas', size: 22, indent: false }));
          break;
        case 'table':
          flush();
          blocks.push(tableFromNode(node));
          break;
        case 'div':
          if (node.attrs['data-latex']) {
            flush();
            blocks.push(bodyParagraph(
              [{ text: `$${node.attrs['data-latex']}$`, style: { math: true } }],
              { indent: false, center: true }
            ));
          } else {
            walk(node.children);
          }
          break;
        case 'br':
          flush();
          break;
        default:
          pending.push(...node.children);
      }
    }
    flush();
  };
  walk(parseHtmlFragments(html));
  return blocks;
}
