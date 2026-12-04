import {
  AlignmentType,
  Document,
  Footer,
  LineRuleType,
  Packer,
  PageNumber,
  Paragraph,
  Table,
  TextRun,
} from 'docx';
import type { Draft, EvidenceCardStatus } from './db.js';
import { htmlToDocxChildren, type ImageResolver } from './html-docx.js';

/**
 * GB/T 9704-2012 layout for 党政机关公文.
 * A4; margins top 37mm, bottom 35mm, left 28mm, right 26mm;
 * title 方正小标宋简体 22pt; body 仿宋_GB2312 16pt; exact 28pt line spacing; 2-character first-line indent.
 */
const A4_WIDTH = 11906;
const A4_HEIGHT = 16838;
const MM_TO_TWIP = 56.6929;

export interface ExportOptions {
  includeEvidence?: boolean;
  title?: string;
  /** Resolves draft <img src> to binary for embedding; omitted = skip images. */
  imageResolver?: ImageResolver;
}

function mm(value: number): number {
  return Math.round(value * MM_TO_TWIP);
}

export function htmlToParagraphs(html: string): string[] {
  const withoutBlocks = html
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\s*\/\s*(p|div|h[1-6]|li|blockquote|pre)\s*>/gi, '\n')
    .replace(/<\s*(p|div|h[1-6]|li|blockquote|pre)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&');

  return withoutBlocks
    .split(/\n+/)
    .map((line) => line.replace(/[ \t\u3000]+/g, ' ').trim())
    .filter(Boolean);
}

function bodyParagraph(text: string): Paragraph {
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED,
    spacing: { line: 560, lineRule: LineRuleType.EXACT, before: 0, after: 0 },
    indent: { firstLine: 640 },
    children: [new TextRun({ text, font: '仿宋_GB2312', size: 32 })],
  });
}

function appendixParagraph(text: string): Paragraph {
  return new Paragraph({
    alignment: AlignmentType.LEFT,
    spacing: { line: 440, lineRule: LineRuleType.EXACT, before: 0, after: 0 },
    children: [new TextRun({ text, font: '楷体_GB2312', size: 24 })],
  });
}

function sourceFileName(path: string): string {
  const cleaned = path.trim().replace(/[\\/]+$/, '');
  if (!cleaned) return '未标注来源';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

function sourceLabel(card: EvidenceCardStatus): string {
  if (card.source_kind === 'web') return '联网核查摘录';
  if (card.source_kind === 'mcp') return `外部 MCP：${sourceFileName(card.source_path)}`;
  if (card.source_kind === 'sag') return `SAG：${sourceFileName(card.source_path)}`;
  const name = sourceFileName(card.source_path);
  const hash = card.source_file_hash?.trim().slice(0, 8);
  return hash ? `${name}（${hash}）` : name;
}

function cardLocation(card: EvidenceCardStatus): string {
  const heading = card.source_heading?.trim();
  if (card.source_kind === 'sag') {
    return `第 ${card.line_start}–${card.line_end} 行${heading ? `，${heading}` : ''}`;
  }
  if (card.source_kind === 'web') {
    return '联网核查摘录，需人工复核来源与时效';
  }
  if (card.source_kind === 'mcp') {
    return '外部 MCP 知识库摘录，仅供比对，需人工复核';
  }
  const page = card.page > 1 ? `第 ${card.page} 页，` : '';
  return `${heading ? `${heading}，` : ''}${page}字符 ${card.offset_start}–${card.offset_end}`;
}

function groupCards(cards: EvidenceCardStatus[]): Array<{ label: string; cards: EvidenceCardStatus[] }> {
  const groups = new Map<string, EvidenceCardStatus[]>();
  for (const card of cards) {
    const label = sourceLabel(card);
    const group = groups.get(label) ?? [];
    group.push(card);
    groups.set(label, group);
  }
  return Array.from(groups, ([label, grouped]) => ({ label, cards: grouped }));
}

export async function buildDocx(
  draft: Draft,
  cards: EvidenceCardStatus[],
  options: ExportOptions = {}
): Promise<Buffer> {
  const title = options.title?.trim() || draft.title || '未命名草稿';

  const children: Array<Paragraph | Table> = [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { line: 720, lineRule: LineRuleType.EXACT, after: 240 },
      children: [new TextRun({ text: title, font: '方正小标宋简体', size: 44, bold: false })],
    }),
    ...htmlToDocxChildren(draft.content, options.imageResolver),
  ];

  if (options.includeEvidence !== false) {
    children.push(
      new Paragraph({
        alignment: AlignmentType.LEFT,
        spacing: { line: 560, lineRule: LineRuleType.EXACT, before: 240 },
        children: [new TextRun({ text: '附：证据卡片清单', font: '黑体', size: 32 })],
      })
    );
    const active = cards.filter((card) => !card.stale);
    const stale = cards.filter((card) => card.stale);
    if (active.length === 0 && stale.length === 0) {
      children.push(appendixParagraph('（无证据卡片）'));
    }
    for (const group of groupCards(active)) {
      children.push(appendixParagraph(`来源：${group.label}（${group.cards.length} 条）`));
      for (const card of group.cards) {
        const selfRef = card.self_reference ? '，同源自证' : '';
        children.push(appendixParagraph(
          `  [${card.verdict}] ${card.claim}\n    引文：“${card.quote}”\n    位置：${cardLocation(card)}${selfRef}`
        ));
      }
    }
    for (const group of groupCards(stale)) {
      children.push(appendixParagraph(`来源：${group.label}（引用失效 ${group.cards.length} 条）`));
      for (const card of group.cards) {
        children.push(appendixParagraph(
          `  [引用失效·${card.verdict}] ${card.claim}\n    原因：${card.staleReason}`
        ));
      }
    }
  }

  const document = new Document({
    creator: 'evidence-writer',
    title,
    sections: [{
      properties: {
        page: {
          size: { width: A4_WIDTH, height: A4_HEIGHT },
          margin: {
            top: mm(37),
            bottom: mm(35),
            left: mm(28),
            right: mm(26),
            header: mm(1.5),
            footer: mm(1.75),
          },
        },
      },
      footers: {
        default: new Footer({
          children: [new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [
              new TextRun({ text: '— ', font: '宋体', size: 28 }),
              new TextRun({ children: [PageNumber.CURRENT], font: '宋体', size: 28 }),
              new TextRun({ text: ' —', font: '宋体', size: 28 }),
            ],
          })],
        }),
      },
      children,
    }],
  });

  return Buffer.from(await Packer.toBuffer(document));
}
