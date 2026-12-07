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
import { defaultExportLayout, type ExportLayout } from './export-layout.js';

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
  /** Local-only rule-based redaction. Never calls a network service. */
  redact?: boolean;
  /** User-supplied local terms (names, student numbers, client names). Never uploaded. */
  redactTerms?: string[];
  /** Page/font layout; defaults to the GB/T 9704 preset for backward compatibility. */
  layout?: ExportLayout;
  /** Export only the evidence-card appendix (used when fidelity mode keeps the body intact). */
  evidenceOnly?: boolean;
}

/** Conservative local patterns only; never a substitute for a human confidentiality review. */
const REDACTION_RULES: Array<{ pattern: RegExp; replacement: string }> = [
  // Longer identifiers first: an 18-digit ID contains a substring that looks like a phone number.
  { pattern: /\b\d{17}[\dXx]\b/g, replacement: '[证件号已脱敏]' },
  { pattern: /\b\d{16,19}\b/g, replacement: '[账号已脱敏]' },
  { pattern: /1[3-9]\d{9}/g, replacement: '[手机号已脱敏]' },
  { pattern: /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, replacement: '[邮箱已脱敏]' },
  {
    pattern: /([\u4e00-\u9fa5]{2,12}(?:银行|公司|集团|研究院|大学|学院))([\u4e00-\u9fa5]{2,10}(?:学院|系|部门|分行|支行|营业部|分公司))/g,
    replacement: '[机构已脱敏]',
  },
  { pattern: /([\u4e00-\u9fa5]{1,4})(先生|女士|同志)/g, replacement: '[姓名已脱敏]$2' },
  {
    pattern: /((?:联系人|经办人|负责人|签字人)[:：]\s*)([\u4e00-\u9fa5]{2,4})/g,
    replacement: '$1[姓名已脱敏]',
  },
  // Standalone 8–12 digit student / employee numbers (after the wider ID rules).
  { pattern: /\b\d{8,12}\b/g, replacement: '[学号工号已脱敏]' },
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactText(value: string, terms: string[] = []): string {
  const customized = terms
    .map((term) => term.trim())
    .filter((term) => term.length >= 2)
    .sort((a, b) => b.length - a.length);
  let result = REDACTION_RULES.reduce(
    (text, rule) => text.replace(rule.pattern, rule.replacement),
    value
  );
  for (const term of customized) {
    result = result.replace(new RegExp(escapeRegExp(term), 'g'), '[自定义词已脱敏]');
  }
  return result;
}

/** Apply redaction to text nodes only, leaving HTML tags and attributes intact. */
function redactHtml(html: string, terms: string[] = []): string {
  return html.split(/(<[^>]+>)/g)
    .map((part) => part.startsWith('<') ? part : redactText(part, terms))
    .join('');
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

function bodyParagraph(text: string, layout: ExportLayout): Paragraph {
  return new Paragraph({
    alignment: AlignmentType.JUSTIFIED,
    spacing: { line: layout.lineSpacing, lineRule: LineRuleType.EXACT, before: 0, after: 0 },
    indent: layout.firstLineIndent > 0 ? { firstLine: layout.firstLineIndent } : undefined,
    children: [new TextRun({ text, font: layout.bodyFont, size: layout.bodySize })],
  });
}

function appendixParagraph(text: string, layout: ExportLayout): Paragraph {
  return new Paragraph({
    alignment: AlignmentType.LEFT,
    spacing: { line: Math.round(layout.lineSpacing * 0.8), lineRule: LineRuleType.EXACT, before: 0, after: 0 },
    children: [new TextRun({ text, font: '楷体_GB2312', size: Math.max(20, layout.bodySize - 8) })],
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
  const redact = options.redact === true;
  const terms = options.redactTerms ?? [];
  const layout = options.layout ?? defaultExportLayout();
  const evidenceOnly = options.evidenceOnly === true;
  const rawTitle = evidenceOnly
    ? `${options.title?.trim() || draft.title || '未命名草稿'} · 证据清单`
    : (options.title?.trim() || draft.title || '未命名草稿');
  const title = redact ? redactText(rawTitle, terms) : rawTitle;
  const appendix = (text: string): Paragraph =>
    appendixParagraph(redact ? redactText(text, terms) : text, layout);

  const children: Array<Paragraph | Table> = [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { line: Math.round(layout.lineSpacing * 1.3), lineRule: LineRuleType.EXACT, after: 240 },
      children: [new TextRun({ text: title, font: layout.titleFont, size: layout.titleSize, bold: false })],
    }),
    ...(evidenceOnly ? [] : htmlToDocxChildren(
      redact ? redactHtml(draft.content, terms) : draft.content,
      options.imageResolver,
      layout,
    )),
  ];

  if (options.includeEvidence !== false) {
    children.push(
      new Paragraph({
        alignment: AlignmentType.LEFT,
        spacing: { line: layout.lineSpacing, lineRule: LineRuleType.EXACT, before: 240 },
        children: [new TextRun({ text: '附：证据卡片清单', font: '黑体', size: layout.bodySize })],
      })
    );
    const active = cards.filter((card) => !card.stale);
    const stale = cards.filter((card) => card.stale);
    if (active.length === 0 && stale.length === 0) {
      children.push(appendix('（无证据卡片）'));
    }
    for (const group of groupCards(active)) {
      children.push(appendix(`来源：${group.label}（${group.cards.length} 条）`));
      for (const card of group.cards) {
        const selfRef = card.self_reference ? '，同源自证' : '';
        const statusLabel: Record<string, string> = {
          verified_fact: '可采信事实',
          working_hypothesis: '研究假设',
          contested: '证据冲突',
          rejected: '已驳回',
        };
        const status = statusLabel[card.epistemic_status] ?? '研究假设';
        const conditions = card.conditions ? `\n    适用条件：${card.conditions}` : '';
        children.push(appendix(
          `  [${card.verdict} · ${status}] ${card.claim}\n    引文：“${card.quote}”\n    位置：${cardLocation(card)}${selfRef}${conditions}`
        ));
      }
    }
    for (const group of groupCards(stale)) {
      children.push(appendix(`来源：${group.label}（引用失效 ${group.cards.length} 条）`));
      for (const card of group.cards) {
        children.push(appendix(
          `  [引用失效·${card.verdict}] ${card.claim}\n    原因：${card.staleReason}`
        ));
      }
    }
  }

  const pageWidth = layout.pageSize === 'Letter' ? 12240 : A4_WIDTH;
  const pageHeight = layout.pageSize === 'Letter' ? 15840 : A4_HEIGHT;
  const document = new Document({
    creator: 'evidence-writer',
    title,
    sections: [{
      properties: {
        page: {
          size: { width: pageWidth, height: pageHeight },
          margin: {
            top: mm(layout.marginTop),
            bottom: mm(layout.marginBottom),
            left: mm(layout.marginLeft),
            right: mm(layout.marginRight),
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
