import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  askQuestion, checkHealth, cowrite, detachProject, getApiBase, getConflicts, resolveConflict, getStatus,
  getWebSearchStatus, polishText, proofreadDocument, proofreadText, resolveProject, searchTiered, setApiBase,
  setSuggestionStatus,
  verifyClaim, continueText,
  recordSnapshot, snapshotTimeline,
  listStyleMemories, learnStyleFromDraft, learnStyleFromEdits, styleBrief,
  type ProjectView, type VerifyOptions, type SnapshotTimeline, type StyleMemoryEntry,
} from './api';
import {
  applyWrite, caretParagraphText, clearMarks, ensureWord, getDocumentIdentity, getDocumentText, getHost,
  getSelectionContext,
  getSelectionText, markSelection, mountPlainDocument, onPlainSelectionChange,
  replaceSelectionIfUnchanged,
  replaceTextInDocument, setWriteSnapshotHook,
  type HostKind, type MarkupRecord, type WriteMode,
} from './word';
import type {
  AskMessage, ConflictAction, ConflictGroup, EvidenceCardView, FormulationFinding, FormulationKind,
  ProofIssue, ProofKind, SearchHit, SourceGrade, StructureKind, StructureSuggestion, TierKey, Verdict,
  VerifyResponse, WebSearchStatus,
} from './types';
import { isSoftProofKind } from './types';
import './styles.css';

/**
 * Preset co-write instructions.
 *
 * These are the four the web panel offers. They cover the common cases — tighten,
 * substantiate, change register, clean up — so the author does not have to compose an
 * instruction to get an ordinary edit.
 */
const COWRITE_PRESETS = ['压缩成一句', '补充证据支撑', '改成公文语体', '纠正错别字并统一术语'];

/** Characters of a quote shown before offering an expand toggle. */
const QUOTE_PREVIEW = 120;

const VERDICT_LABEL: Record<Verdict, string> = {
  support: '支持',
  contradict: '不支持',
  qualify: '部分印证',
  unclear: '存疑',
};

/**
 * Verdict badge presentation, mirrored from the web panel's `verdictMeta`.
 *
 * The icon is what makes a column of badges scannable: colour alone is not a
 * reliable channel at 11px, and the web panel has always carried the glyph.
 */
const VERDICT_META: Record<Verdict, { icon: string }> = {
  support: { icon: '✓' },
  contradict: { icon: '×' },
  qualify: { icon: '~' },
  unclear: { icon: '?' },
};

const TIER_LABEL: Record<string, string> = {
  project: '项目库', general: '通用库', mcp: '外部MCP', sag: '外部MCP', web: '联网核查',
  // The backend labels any local-library hit 'local' unless it knows the tier, and the
  // tier is what the reader needs — 'local' on its own would be a fifth bucket that no
  // filter matches.
  local: '通用库',
};

/**
 * Proofreading defect labels and glyphs.
 *
 * A proofread card borrows the evidence card's shell so the pane has one
 * rendering path, but its header must not read "支持 / 存疑" — those are claims
 * about sources, and a misplaced comma is neither supported nor doubted. The
 * kind takes the badge slot, drawn from this map.
 *
 * `tone` picks the badge colour: high for defects that change meaning (a wrong
 * number, a contradiction), medium for ones that merely look wrong, low for
 * polish. Colour is reused from the verdict palette so the column stays legible
 * without introducing a fourth hue system.
 */
const PROOF_KIND_META: Record<ProofKind, { label: string; icon: string; tone: 'contradict' | 'qualify' | 'unclear' }> = {
  typo:        { label: '错别字', icon: '字', tone: 'qualify' },
  grammar:     { label: '语法',   icon: '句', tone: 'contradict' },
  punct:       { label: '标点',   icon: '、', tone: 'qualify' },
  wording:     { label: '用词',   icon: '词', tone: 'unclear' },
  number:      { label: '数字不一致', icon: '#', tone: 'contradict' },
  quote:       { label: '引文不符',   icon: '“', tone: 'contradict' },
  consistency: { label: '前后矛盾',   icon: '≠', tone: 'contradict' },
  filler:      { label: '套话空转',   icon: '空', tone: 'unclear' },
  redundancy:  { label: '冗余重复',   icon: '冗', tone: 'unclear' },
  style:       { label: '文风建议',   icon: '风', tone: 'unclear' },
};

/**
 * Document types the author can select. This is only a label sent to the web
 * service — all style knowledge lives there, keyed by this exact string, so the
 * add-in stays a thin client. The list is editable locally; a type with no
 * memory simply injects nothing.
 */
const DEFAULT_DOC_TYPES = ['通用公文', '工作报告', '领导讲话', '信息简报', '调研报告', '会议纪要'];
const DOC_TYPES_KEY = 'evidence-writer.docTypes';

/** Read-only advice about paragraph organisation. Never an apply button. */
const STRUCTURE_META: Record<StructureKind, { label: string; icon: string }> = {
  reorder: { label: '调整顺序', icon: '⇄' },
  merge: { label: '合并段落', icon: '⧉' },
  split: { label: '拆分段落', icon: '⤬' },
  move: { label: '移动位置', icon: '↷' },
  cut: { label: '建议删除', icon: '−' },
};

const PROOF_SEVERITY_LABEL: Record<'high' | 'medium' | 'low', string> = {
  high: '高', medium: '中', low: '低',
};

/**
 * Formulation labels.
 *
 * These cards answer a different question from a proofreading card: not "is this
 * sentence sound?" but "does an authoritative source write it this way?". The
 * glyphs are distinct for that reason — a 文件名称 problem should not look like a
 * misplaced comma.
 */
const FORMULATION_META: Record<FormulationKind, { label: string; icon: string }> = {
  document_title: { label: '文件名称', icon: '《' },
  meeting: { label: '会议名称', icon: '会' },
  quotation: { label: '重要论断', icon: '引' },
  term: { label: '专业表述', icon: '辞' },
};

const SOURCE_GRADE_LABEL: Record<SourceGrade, string> = {
  official: '中央权威',
  regulator: '监管部门',
  media: '媒体报道',
  other: '其他来源',
};

/**
 * The API speaks in enums (`verified_fact`, `support`); the pane must speak in
 * Chinese. Without this map those tokens leaked straight into the UI.
 */
const EPISTEMIC_LABEL: Record<string, { label: string; cls: string }> = {
  // Wording is transcribed from web/src/panels.tsx (epistemicMeta). The pane had
  // drifted to its own vocabulary — "工作假设" for 研究假设, "已否定" for 已驳回 —
  // so the same status read as two different concepts in the two surfaces.
  verified_fact: { label: '可采信事实', cls: 'ep-fact' },
  working_hypothesis: { label: '研究假设', cls: 'ep-hypo' },
  contested: { label: '证据冲突', cls: 'ep-contested' },
  rejected: { label: '已驳回', cls: 'ep-rejected' },
};

const STRENGTH_LABEL: Record<string, string> = {
  strong: '证据强', moderate: '证据中', weak: '证据弱', invalid: '不可用',
};

const ACTIONS: Array<{ key: Action; label: string; title: string }> = [
  { key: 'verify', label: '核验', title: '调用完整核验，给出判定与理由' },
  // Proofread sits next to verify but is not a lesser version of it: verify asks
  // whether a source backs the sentence, proofread asks whether the sentence is
  // itself sound. Both produce cards, so they are adjacent rather than merged.
  { key: 'proof', label: '校对', title: '检查错别字、语法、标点、用词与数据一致性，直接给出修改' },
  // 改写 and 续写 are no longer chips of their own. They are the same request as a
  // question with a different object — selection in, model out, text back — so
  // 问AI reads the intent from what the author types ("改得更简洁" rewrites,
  // "接着写" continues, anything else is answered). A bar of verbs made the author
  // pick a mode before saying what they wanted.
  { key: 'ask', label: '问AI', title: '提问、改写或续写——直接说出你想要什么' },
  { key: 'cowrite', label: '人机双写', title: '按指令改写，只动选中区域' },
];

type Action = 'verify' | 'proof' | 'proofdoc' | 'polish' | 'continue' | 'ask' | 'cowrite';

/** Text preloaded into the browser sandbox document. */
const PLAIN_SEED = [
  'Evidence Writer 沙箱文档',
  '',
  '把光标放在下面这段文字的任意位置，或选中一句话，右侧面板会立刻检索本地证据。',
  '',
  'Evidence based writing requires verifiable citations and stable source pointers.',
  '',
  '北京银行以科技金融为突破口，通过专营支行与专属产品体系服务硬科技企业，形成了覆盖初创期到成熟期的全周期服务体系。',
  '',
  '（在此处直接编辑、粘贴你自己的段落做实测。）',
].join('\n');

/** Derive a readable source name from a path: the file, never the software. */
function sourceName(path: string): string {
  const clean = (path || '').split(/[\\/]/).filter(Boolean).pop() || path || '未知来源';
  return clean.replace(/\.(pdf|docx?|md|markdown|txt)$/i, '');
}

function cardSource(card: EvidenceCardView): string {
  if (card.sourceKind === 'web') return `联网 · ${card.url ? '查看原文' : sourceName(card.path)}`;
  if (card.sourceKind === 'sag' || card.sourceKind === 'mcp') {
    const at = card.lineStart ? ` · 行 ${card.lineStart}${card.lineEnd && card.lineEnd !== card.lineStart ? `-${card.lineEnd}` : ''}` : '';
    return `${sourceName(card.path)}${at}`;
  }
  const page = card.page > 1 ? ` · 第 ${card.page} 页` : '';
  return `${sourceName(card.path)}${page}`;
}

/**
 * The document a card cites, named the way the web panel names it.
 *
 * The web panel's `sourceLabel` exists because a raw path or an `mcp://` URL is
 * not a citation: the reader needs 《三国演义》, not the name of the tool that
 * returned it. MCP hits in particular store the tool name in `sourceHeading`,
 * so the real document has to come from `path` for those.
 */
/**
 * Source bucket for an unverified candidate.
 *
 * A `SearchHit` carries `tier` and `source` rather than the card's `sourceKind`,
 * so it needs its own mapping onto the same four filter buckets. Reusing the card
 * helper produced "外部MCP" pills that no filter chip matched.
 */
function hitTierKey(hit: SearchHit): string {
  const raw = hit.tier ?? hit.source ?? 'general';
  if (raw === 'sag') return 'mcp';
  if (raw === 'local') return 'general';
  if (raw === 'project' || raw === 'general' || raw === 'mcp' || raw === 'web') return raw;
  return 'general';
}

function sourceLabel(card: EvidenceCardView): string {
  if (card.sourceKind === 'mcp' || card.sourceKind === 'sag' || card.tier === 'mcp') {    const base = card.path.split(/[\\/]/).pop() ?? card.path;
    if (base && !/^mcp:\/\//i.test(base)) {
      const file = base.replace(/\.(pdf|md|markdown|docx?|txt|epub)$/i, '').trim();
      if (file) return file;
    }
  }
  if (card.sourceHeading?.trim()) return card.sourceHeading.trim();
  if (card.sourceKind === 'web' && card.url) {
    try { return new URL(card.url).hostname; } catch { return card.url; }
  }
  const base = card.path.split(/[\\/]/).pop() ?? card.path;
  const readable = base.replace(/\.(pdf|md|markdown|docx?|txt|epub)$/i, '');
  return card.libraryName ? `${card.libraryName} · ${readable}` : readable;
}

/** Where inside the document the quote sits, as a short pill. */
function cardLocation(card: EvidenceCardView): string {
  const isMcp = card.sourceKind === 'sag' || card.documentId === null;
  if (isMcp) return `L${card.lineStart ?? 0}–${card.lineEnd ?? 0}`;
  return card.page > 1 ? `p.${card.page}` : '文本';
}

function hitSource(hit: SearchHit): string {
  const at = hit.lineStart ? ` · 行 ${hit.lineStart}${hit.lineEnd && hit.lineEnd !== hit.lineStart ? `-${hit.lineEnd}` : ''}` : '';
  const page = hit.page && hit.page > 1 ? ` · 第 ${hit.page} 页` : '';
  return `${sourceName(hit.path)}${at || page}`;
}

function sourceStrength(card: EvidenceCardView): { label: string; className: string } | null {
  if (!card.strength) return null;
  return { label: card.strength.label, className: `strength-${card.strength.level}` };
}

/**
 * Split a passage into claim-sized clauses.
 *
 * The verifier checks one claim against the corpus and asks the model to quote a
 * passage that bears on the whole of it. Hand it a 50-character paragraph and it
 * tries to find one passage supporting every clause at once, then fails the
 * citation check and drops all the candidates ("passageId not in the supplied
 * evidence set"). Measured on the sandbox paragraph: 0 cards from 6 hits as one
 * unit, 4 cards when split.
 *
 * Splits on Chinese and Latin sentence enders, keeps the punctuation with the
 * clause it closes, and drops fragments too short to carry a claim. Returns a
 * single-element array when the input is already one claim, so the caller can
 * skip the merge path entirely.
 */
function splitClaims(text: string): string[] {
  const normalized = text.trim();
  if (!normalized) return [];
  // Chinese prose runs several claims into one period, separated by commas:
  // "A为突破口，通过B服务C，形成了D。" is three checkable claims and one sentence.
  // Splitting on enders alone left that as a single unit, which is exactly the
  // input the verifier fails on. Commas are therefore boundaries too.
  const parts = normalized
    .split(/(?<=[。！？!?；;\n])|(?<=[，,])/u)
    .map((piece) => piece.trim())
    .filter(Boolean);
  // A clause under ~8 characters is a fragment ("此外。" / "（注）"), not a claim;
  // gluing it to the previous one keeps the sentence intact.
  const merged: string[] = [];
  for (const piece of parts) {
    const bare = piece.replace(/[。！？!?；;，,\s]/gu, '');
    if (bare.length < 8 && merged.length) merged[merged.length - 1] += piece;
    else merged.push(piece);
  }
  const usable = merged.filter((piece) => piece.replace(/[。！？!?；;，,\s]/gu, '').length >= 4);
  // One clause in, one clause out: no point paying for the merge path.
  return usable;
}

/** A passage is only as trustworthy as its weakest clause. */
function worstVerdict(verdicts: Array<Verdict | undefined>): Verdict {
  const order: Verdict[] = ['contradict', 'unclear', 'qualify', 'support'];
  for (const candidate of order) {
    if (verdicts.includes(candidate)) return candidate;
  }
  return 'unclear';
}

/**
 * Describe which tiers the candidate list actually came from.
 *
 * A hard-coded "本地候选 N" made an all-local list and a mixed list look identical.
 */
/**
 * Defect counts per kind, most common first.
 *
 * Ordered by frequency rather than by the enum: with seven kinds the reader
 * wants to know which problem dominates this draft, and the enum order is an
 * implementation detail that happens to look sorted.
 */
/**
 * What the author is asking 问AI to do.
 *
 * 改写 and 续写 used to be their own action chips, but they are the same request
 * as a question with a different object: all three take a selection, send it to a
 * model with evidence, and come back with text. Keeping them as separate buttons
 * made the bar a menu of verbs when the author was really just typing what they
 * wanted. So the intent is read from the instruction itself.
 *
 * Rules, not a model call: this runs on every keystroke, and a network round-trip
 * to decide which endpoint to hit would cost more than the endpoint itself. The
 * vocabulary is small and the phrases are ones an office writer actually types.
 */
export type AskIntent = 'ask' | 'polish' | 'continue';

/** 续写: the author wants MORE text after what exists. */
const CONTINUE_HINTS = [
  '续写', '接着写', '继续写', '往下写', '写下去', '接下来写', '补充一段',
  '再写一段', '往后写', '顺延', '接续', '扩写一段',
];

/**
 * 改写: the author wants the EXISTING text changed in place.
 *
 * Ordered after continue in the matcher because 扩写 contains 写 and several
 * rewrite phrasings mention 写 too; the continue list claims those first.
 */
const POLISH_HINTS = [
  '改写', '润色', '修改', '改成', '改为', '精简', '压缩', '缩短', '扩写',
  '扩充', '展开', '调整', '重写', '优化', '更简洁', '更正式', '更书面',
  '更口语', '换个说法', '换一种说法', '改得', '写得',
];

export function detectIntent(instruction: string): AskIntent {
  const text = instruction.trim();
  if (!text) return 'ask';
  // Short imperative instructions are almost always an edit request; a sentence
  // ending in ？ or containing 为什么/如何 is a question, whatever words it holds.
  const isQuestion = /[?？]\s*$/.test(text) || /^(为什么|为何|怎么|如何|什么|哪些|是否|能否|请问|有没有)/.test(text);
  const hasContinue = CONTINUE_HINTS.some((hint) => text.includes(hint));
  const hasPolish = POLISH_HINTS.some((hint) => text.includes(hint));
  // A question wins over a keyword: "为什么要这样改写" asks why, not for a rewrite.
  if (isQuestion && !hasContinue) return 'ask';
  if (hasContinue) return 'continue';
  if (hasPolish) return 'polish';
  return 'ask';
}

export const INTENT_LABEL: Record<AskIntent, string> = {
  ask: '提问',
  polish: '改写',
  continue: '续写',
};

function countProofKinds(issues: ProofIssue[]): Array<[ProofKind, number]> {
  const counts = new Map<ProofKind, number>();
  for (const issue of issues) counts.set(issue.kind, (counts.get(issue.kind) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

function tierBreakdown(hits: SearchHit[]): string {
  const counts = new Map<string, number>();
  for (const hit of hits) {
    const key = hit.tier ?? hit.source;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([key, count]) => `${TIER_LABEL[key] ?? key} ${count}`);
  return parts.length ? parts.join(' · ') : `候选 ${hits.length}`;
}

/**
 * Spinning gear shown while a request is in flight.
 *
 * Retrieval can spend seconds in the external tiers with no other output, and a
 * disabled button alone reads as "broken" rather than "working". The SVG is inline
 * so it needs no asset and inherits `currentColor` from its host.
 */
function Spinner({ label }: { label?: string }) {
  return (
    <span className="spinner" role="status" aria-live="polite">
      <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" focusable="false">
        <path
          fill="currentColor"
          d="M19.14 12.94a7.6 7.6 0 0 0 .05-1.88l2.03-1.58a.5.5 0 0 0 .12-.63l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.3 7.3 0 0 0-1.62-.94l-.36-2.54a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.54c-.58.24-1.12.55-1.62.94l-2.39-.96a.5.5 0 0 0-.6.22L2.72 8.85a.5.5 0 0 0 .12.63l2.03 1.58a7.6 7.6 0 0 0 0 1.88l-2.03 1.58a.5.5 0 0 0-.12.63l1.92 3.32c.13.22.39.3.6.22l2.39-.96c.5.39 1.04.7 1.62.94l.36 2.54c.04.24.25.42.5.42h3.84c.25 0 .46-.18.5-.42l.36-2.54c.58-.24 1.12-.55 1.62-.94l2.39.96c.21.08.47 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.63l-2.03-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8.5a3.5 3.5 0 0 1 0 7Z"
        />
      </svg>
      {label && <span>{label}</span>}
    </span>
  );
}

/**
 *
 * Two earlier versions were wrong in opposite ways. Concatenating then truncating
 * (`Object.values(tiers).flat().slice(0, 6)`) took the first six rows in object
 * order, so one talkative tier filled the budget and the rest vanished. Pure
 * round-robin fixed that but ignored relevance, so a 10% row could outrank an 84% one
 * just because its tier came earlier in the rotation.
 *
 * Here relevance decides order, with one guaranteed slot per tier so a single strong
 * library cannot hide the others entirely.
 */
function mergeCandidates(
  tiers: Partial<Record<string, SearchHit[]>>,
  limit: number,
): SearchHit[] {
  const order = ['project', 'general', 'mcp', 'sag', 'web'];
  const relevanceOf = (hit: SearchHit): number => hit.relevance ?? -1;

  const pools = order
    .map((key) => ({ key, rows: [...(tiers[key] ?? [])].sort((a, b) => relevanceOf(b) - relevanceOf(a)) }))
    .filter((pool) => pool.rows.length > 0);

  const picked: SearchHit[] = [];
  // Reserve the best row of the first tiers whose best row is genuinely relevant,
  // so the list cannot be all-one-source while another tier found something useful.
  const best = pools
    .map((pool) => ({ pool, top: pool.rows[0] }))
    .filter((entry) => relevanceOf(entry.top) > 0)
    .sort((a, b) => relevanceOf(b.top) - relevanceOf(a.top));
  for (const entry of best) {
    if (picked.length >= Math.max(1, Math.min(limit - 1, best.length))) break;
    picked.push(entry.top);
    entry.pool.rows.shift();
  }

  // Fill the remainder strictly by relevance across all tiers.
  const rest = pools.flatMap((pool) => pool.rows).sort((a, b) => relevanceOf(b) - relevanceOf(a));
  for (const hit of rest) {
    if (picked.length >= limit) break;
    picked.push(hit);
  }

  return picked.sort((a, b) => relevanceOf(b) - relevanceOf(a)).slice(0, limit);
}

export default function App() {
  const [apiInput, setApiInput] = useState(getApiBase());
  const [connected, setConnected] = useState<boolean | null>(null);
  const [connectionNote, setConnectionNote] = useState('');
  const [ready, setReady] = useState(false);
  const [hostKind, setHostKind] = useState<HostKind>('none');
  const [hostError, setHostError] = useState('');
  const [selection, setSelection] = useState('');
  // The paragraph under the caret, tracked so the action chips stay usable when
  // the author clicks inside a sentence instead of selecting one. Kept in state
  // rather than read during render: reading the DOM on every render would tie the
  // paint to the selection and make React the source of a value it cannot see.
  const [caretText, setCaretText] = useState('');
  /**
   * Proofreading results, kept apart from `result`.
   *
   * A proofread run has no verdict, no sources and no strength, so folding it
   * into VerifyResponse would force every card renderer to answer "is this a
   * fact or a comma?" The card column shows one or the other; running either
   * clears the other, because mixing them in one column made a typo look like a
   * failed fact check.
   */
  const [proofIssues, setProofIssues] = useState<ProofIssue[] | null>(null);
  const [structures, setStructures] = useState<StructureSuggestion[]>([]);
  /** Formulation findings ride alongside the issues but are rendered apart. */
  const [formulations, setFormulations] = useState<FormulationFinding[]>([]);
  const [proofNote, setProofNote] = useState('');
  const [proofScope, setProofScope] = useState<'selection' | 'document'>('selection');
  /** Which issues the author has already accepted, keyed by kind+offset. */
  const [appliedIssues, setAppliedIssues] = useState<string[]>([]);
  /**
   * Issues ticked for batch adoption, keyed by kind+offset.
   *
   * Separate from `appliedIssues`: selected-but-not-yet-applied is a different
   * state from already-replaced, and conflating them would untick a card the
   * moment it was applied, losing the record of what this run changed.
   */
  const [selectedIssues, setSelectedIssues] = useState<string[]>([]);
  const [result, setResult] = useState<VerifyResponse | null>(null);
  const [hits, setHits] = useState<SearchHit[]>([]);
  /** Weakly related cards are collapsed by default: they are context, not evidence. */
  const [showWeakCards, setShowWeakCards] = useState(false);
  /** Optional cuts start folded: the author's first job is the hard defects. */
  const [showSoftProof, setShowSoftProof] = useState(false);
  // A hard defect changes meaning; a soft finding only proposes a cut. Splitting
  // them here keeps the batch bar honest — "全选" never silently deletes a span
  // the author has not opened the "建议删" column to see.
  const hardIssues = useMemo(
    () => (proofIssues ?? []).filter((issue) => !isSoftProofKind(issue.kind)),
    [proofIssues],
  );
  const softIssues = useMemo(
    () => (proofIssues ?? []).filter((issue) => isSoftProofKind(issue.kind)),
    [proofIssues],
  );
  const [busy, setBusy] = useState<Action | 'write' | null>(null);
  /** Candidate retrieval is silent otherwise: external tiers can take seconds. */
  const [searching, setSearching] = useState(false);
  /**
   * Pending co-write result.
   *
   * Held here instead of jumping to the generic write-back panel so the author can
   * compare against the original in place and accept or reject without leaving the
   * instruction they just typed. `mode` records where it will land.
   */
  const [pendingEdit, setPendingEdit] = useState<{
    text: string;
    original: string;
    mode: WriteMode;
    /** Validated citations behind this edit; 0 means treat it as a research hypothesis. */
    evidenceCount: number;
    warning?: string;
  } | null>(null);
  /**
   * Verdict and source filters for the card list.
   *
   * Without them a nine-card result is a single undifferentiated column: the author
   * cannot isolate the contradiction they need to act on, nor check whether the
   * 通用库 and 联网 tiers agree. Persisted so the choice survives a re-verify.
   */
  /** Ask without carrying the selection, for document-level questions. */
  const [askWithoutSelection, setAskWithoutSelection] = useState(false);
  /** How the last verification was performed; shown above the counts. */
  const [verifyNote, setVerifyNote] = useState('');
  const [verdictFilter, setVerdictFilter] = useState<Verdict | 'all'>(
    () => (localStorage.getItem('evidence-writer:verdict-filter') as Verdict | null) ?? 'all',
  );
  const [sourceFilter, setSourceFilter] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('evidence-writer:card-sources') ?? 'null') as string[] | null;
      return saved?.length ? saved : ['project', 'general', 'mcp', 'web'];
    } catch { return ['project', 'general', 'mcp', 'web']; }
  });
  /**
   * Conflicting verdict groups for the current draft.
   *
   * Loaded after a verification rather than on every selection change: a conflict is
   * a property of the accumulated evidence set, not of the sentence under the cursor.
   */
  const [conflicts, setConflicts] = useState<ConflictGroup[]>([]);
  const [showConflicts, setShowConflicts] = useState(false);
  /** Where a co-write result will land; chosen before generating, not after. */
  const [writeMode, setWriteMode] = useState<WriteMode>('replace');
  /** Text captured when the co-write panel opened, to detect edits made meanwhile. */
  const [cowriteSnapshot, setCowriteSnapshot] = useState('');
  /** Card ids whose full quote is expanded; long statute articles are clipped by default. */
  const [expandedQuotes, setExpandedQuotes] = useState<number[]>([]);
  /**
   * Cards opened for detail. With two or more results the column defaults to a
   * single line per card — verdict, source, relevance — so a whole verification fits
   * on one screen and the distribution is readable at a glance. The web panel has
   * always behaved this way; here every card rendered in full, which turned five
   * results into a page of scrolling before the author could see any of them.
   */
  const [expandedCards, setExpandedCards] = useState<number[]>([]);
  /**
   * Collapse everything when a new verification arrives.
   *
   * Card ids are database ids and a re-verification of the same sentence returns
   * the same ids, so an `expandedCards` entry survived into the next result and
   * the column came back fully open. The web panel resets on the card-set key
   * for exactly this reason; the pane had no equivalent and behaved differently
   * from the panel it is supposed to mirror.
   */
  useEffect(() => {
    setExpandedCards([]);
    setExpandedQuotes([]);
  }, [result]);
  /**
   * Whether the verdict's reasoning is shown. Collapsed by default: the badge, the
   * summary strip and the cards already state the conclusion, and the full argument
   * is something the author consults after deciding the result is worth reading.
   */
  const [reasonOpen, setReasonOpen] = useState(false);

  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [marks, setMarks] = useState<MarkupRecord[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  /** Binding details are reference material, not something to read per selection. */
  const [showProject, setShowProject] = useState(false);
  const [action, setAction] = useState<Action | 'write' | null>(null);
  const [instruction, setInstruction] = useState('');
  const [messages, setMessages] = useState<AskMessage[]>([]);
  const [plainDemo, setPlainDemo] = useState(false);
  const [project, setProject] = useState<ProjectView | null>(null);
  const [docIdentity, setDocIdentity] = useState<{ path: string; title: string } | null>(null);
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectNote, setProjectNote] = useState('');
  const [timeline, setTimeline] = useState<SnapshotTimeline | null>(null);
  const [timelineBusy, setTimelineBusy] = useState(false);
  const [showTimeline, setShowTimeline] = useState(false);
  // Document type drives style memory. Empty = no style injected. Persisted so
  // the author picks once per habit, not once per button press.
  const [docType, setDocType] = useState(() => localStorage.getItem('evidence-writer.docType') ?? '');
  const [docTypes, setDocTypes] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(DOC_TYPES_KEY) ?? 'null');
      return Array.isArray(saved) && saved.length ? saved.map(String) : DEFAULT_DOC_TYPES;
    } catch { return DEFAULT_DOC_TYPES; }
  });
  const [showStyle, setShowStyle] = useState(false);
  const [styleEntries, setStyleEntries] = useState<StyleMemoryEntry[]>([]);
  const [styleTypes, setStyleTypes] = useState<Array<{ doc_type: string; entries: number }>>([]);
  const [styleBusy, setStyleBusy] = useState(false);
  const [styleNote, setStyleNote] = useState('');
  /** Kept apart from styleNote: this one reports inside the version panel, which
   *  renders whether or not the style panel is open. */
  const [handLearnNote, setHandLearnNote] = useState('');
  const [styleDraftText, setStyleDraftText] = useState('');
  const [draftId, setDraftId] = useState<number | undefined>(undefined);
  // Web is on unless the author explicitly turned it off. It used to default to
  // false, so a fresh install silently skipped the web tier even after the server
  // had been configured for it — the setting existed but did nothing until found.
  const [webEnabled, setWebEnabled] = useState(
    () => localStorage.getItem('evidence-writer.webVerify') !== '0',
  );
  const [webService, setWebService] = useState<WebSearchStatus | null>(null);
  const [tiers, setTiers] = useState<TierKey[]>(() => {
    // v3: MCP became a working source (local SAG knowledge base), so an empty or
    // older saved selection would silently keep it switched off. Re-seed from the
    // new default and let the author narrow it afterwards.
    const DEFAULTS: TierKey[] = ['project', 'general', 'mcp'];
    try {
      const saved = JSON.parse(localStorage.getItem('evidence-writer:tiers:v3') || 'null') as TierKey[] | null;
      if (Array.isArray(saved) && saved.length) return saved;
      localStorage.setItem('evidence-writer:tiers:v3', JSON.stringify(DEFAULTS));
      return DEFAULTS;
    } catch { return DEFAULTS; }
  });
  const localTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectionRef = useRef('');
  const requestSeq = useRef(0);

  /**
   * The project bound to this document wins over any draft id carried over from a
   * previous action: "项目库" must always mean the file the author is looking at.
   */
  const verifyOptions = useCallback((): VerifyOptions => {
    const scopedDraftId = project?.id ?? draftId;
    return {
      includeWeb: webEnabled,
      tiers: [...tiers, ...(webEnabled && !tiers.includes('web') ? ['web' as TierKey] : [])],
      ...(scopedDraftId ? { draftId: scopedDraftId } : {}),
      ...(docType ? { docType } : {}),
    };
  }, [webEnabled, tiers, draftId, project, docType]);

  const testConnection = useCallback(async (base?: string) => {
    if (base) {
      setApiBase(base);
      setApiInput(base);
    }
    try {
      const health = await checkHealth();
      const status = await getStatus().catch(() => null);
      setConnected(true);
      setConnectionNote(`已连接 v${health.version ?? '?'}${status?.model?.available === false ? ' · 模型未配置' : ''}`);
      void getWebSearchStatus().then(setWebService).catch(() => setWebService(null));
    } catch (cause) {
      setConnected(false);
      setConnectionNote((cause as Error).message);
      setWebService(null);
    }
  }, []);

  useEffect(() => {
    void testConnection();
    void ensureWord()
      .then((kind) => { setHostKind(kind); setReady(true); })
      .catch((cause: Error) => {
        // A failed host handshake must not leave the pane looking empty: record the
        // reason as a host-level notice so the panels below still render and explain
        // themselves instead of showing a blank shell.
        setHostKind('none');
        setHostError(cause.message);
        // Report it too: when the pane is blank there is no console to read.
        try {
          void fetch('/api/client-log', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              kind: 'ensureWord-failed',
              message: cause.message.slice(0, 1500),
              detail: (cause.stack ?? '').slice(0, 3000),
            }),
          }).catch(() => undefined);
        } catch { /* ignore */ }
      });
  }, [testConnection]);

  /** Local, model-free retrieval fires as soon as the selection settles. */
  const refreshSelection = useCallback(async () => {
    try {
      let text = await getSelectionText();
      selectionRef.current = text;
      setSelection(text);
      // A collapsed selection means the author clicked inside a sentence. Keep
      // that paragraph as the fallback target so 核验 and 检索 still have
      // something to work on instead of going quiet.
      const near = text ? '' : caretParagraphText();
      setCaretText(near);
      if (localTimer.current) clearTimeout(localTimer.current);
      if (!text && !near) { setHits([]); return; }
      // Named `text` to keep the retrieval call readable: it is the string being
      // checked against the corpus, whether the author selected it or parked the
      // caret in it. tests/word-addin-workbench pins `searchTiered(text`.
      if (!text && near) text = near;
      localTimer.current = setTimeout(async () => {
        const seq = ++requestSeq.current;
        setSearching(true);
        try {
          const scoped = project?.id ?? draftId;
          const data = await searchTiered(text, {
            tiers: [...tiers, ...(webEnabled ? ['web' as TierKey] : [])],
            limit: 6,
            ...(scoped ? { draftId: scoped } : {}),
          });
          if (seq !== requestSeq.current || (selectionRef.current || caretParagraphText()) !== text) return;
          setHits(mergeCandidates(data.tiers, 6));
        } catch {
          if (seq === requestSeq.current) setHits([]);
        } finally {
          if (seq === requestSeq.current) setSearching(false);
        }
      }, 400);
    } catch (cause) {
      setError((cause as Error).message);
    }
  }, [tiers, webEnabled, project, draftId]);

  useEffect(() => {
    if (!ready) return;
    void refreshSelection();
    if (hostKind === 'plain') {
      return onPlainSelectionChange(() => { void refreshSelection(); });
    }
    const handler = () => { void refreshSelection(); };
    try {
      Office.context.document.addHandlerAsync(Office.EventType.DocumentSelectionChanged, handler);
      return () => {
        try { Office.context.document.removeHandlerAsync(Office.EventType.DocumentSelectionChanged, handler); } catch { /* ignore */ }
      };
    } catch { return; }
  }, [ready, hostKind, refreshSelection]);

  /** Sandbox shell only: give the pane a document to read a selection from. */
  useEffect(() => {
    if (hostKind !== 'plain') return;
    const mount = document.getElementById('plain-host');
    if (mount) {
      mountPlainDocument(mount, PLAIN_SEED);
      const editor = document.getElementById('ew-plain-doc');
      const tip = document.querySelector('.sandbox-tip');
      if (editor && tip) tip.after(editor);
    }
  }, [hostKind]);

  /* ---- Version snapshots -----------------------------------------------
   * Every AI write is bracketed by a pre-ai and an ai snapshot (wired in word.ts).
   * Opening a document lays down a human baseline. The delta after the last ai
   * snapshot is the author's own hand — previously discarded, now reviewable.
   */
  const snapshotKeyRef = useRef('');
  const snapshotDraftRef = useRef<number | null>(null);

  /** Stable document key: full path in Word, a sandbox-scoped key otherwise. */
  const docKeyOf = (identity: { path: string; title: string } | null): string => {
    if (!identity) return '';
    return identity.path || `sandbox:${identity.title || 'doc'}`;
  };

  /** Capture the current body as a snapshot. Never throws into the caller. */
  const writeSnapshot = useCallback(async (origin: 'ai' | 'human' | 'pre-ai', reason: string) => {
    const docKey = snapshotKeyRef.current;
    if (!docKey || hostKind === 'none') return;
    try {
      const content = await getDocumentText();
      if (!content) return;
      await recordSnapshot({
        docKey,
        title: docIdentity?.title ?? '',
        content,
        origin,
        reason,
        draftId: snapshotDraftRef.current,
      });
    } catch {
      // Snapshots are advisory; a missing service must not disturb the session.
    }
  }, [hostKind, docIdentity?.title]);

  // Register the write hook once. It reads refs, not state, so it always sees the
  // current document even though the hook function itself is installed for good.
  useEffect(() => {
    setWriteSnapshotHook((phase, reason) => writeSnapshot(phase, reason));
    return () => setWriteSnapshotHook(null);
  }, [writeSnapshot]);

  /**
   * Read the open document's identity and look up (never create) its project.
   *
   * Runs for both shells: the sandbox reports a title-only identity, which is
   * enough for a title-based lookup, and the Word host reports a real path. When
   * the host never came up there is nothing to identify, so this stays idle.
   */
  const refreshProject = useCallback(async () => {
    if (hostKind === 'none') return;
    try {
      const identity = await getDocumentIdentity();
      setDocIdentity(identity);
      snapshotKeyRef.current = docKeyOf(identity);
      const result = await resolveProject({
        ...(identity.path ? { sourcePath: identity.path } : {}),
        ...(identity.title ? { title: identity.title } : {}),
        create: false,
      });
      setProject(result.project ?? null);
      snapshotDraftRef.current = result.project?.id ?? null;
      // Opening baseline: the state the author starts from. Deduped server-side,
      // so reopening an unchanged document adds nothing.
      void writeSnapshot('human', 'open');
    } catch (cause) {
      setProjectNote((cause as Error).message);
    }
  }, [hostKind, writeSnapshot]);

  useEffect(() => { void refreshProject(); }, [refreshProject]);

  /**
   * Build the attribution timeline. The current live body is sent so the last
   * (uncommitted) stretch — the author's hand since the final AI write — shows up
   * as a red hop even before any explicit snapshot is taken.
   */
  const refreshTimeline = useCallback(async (): Promise<SnapshotTimeline | null> => {
    const docKey = snapshotKeyRef.current;
    if (!docKey || hostKind === 'none') { setTimeline({ ok: true, changes: [], baselineId: null, snapshotCount: 0 }); return null; }
    setTimelineBusy(true);
    try {
      const currentText = await getDocumentText().catch(() => '');
      const data = await snapshotTimeline(docKey, currentText || undefined);
      setTimeline(data);
      return data;
    } catch (cause) {
      setError((cause as Error).message);
      return null;
    } finally { setTimelineBusy(false); }
  }, [hostKind]);

  /** Open the review panel and populate it in one step. */
  const openTimeline = async () => {
    setShowTimeline(true);
    setError('');
    await refreshTimeline();
  };

  // ── Style memory (web-side) ───────────────────────────────────────────────
  const selectDocType = (value: string) => {
    setDocType(value);
    if (value) localStorage.setItem('evidence-writer.docType', value);
    else localStorage.removeItem('evidence-writer.docType');
  };

  const refreshStyle = useCallback(async (type: string) => {
    setStyleBusy(true);
    try {
      const data = await listStyleMemories(type || undefined);
      setStyleEntries(data.entries ?? []);
      setStyleTypes(data.types ?? []);
      // Surface types learned elsewhere (e.g. from the web panel) in the picker.
      setDocTypes((current) => {
        const extras = (data.types ?? []).map((t) => t.doc_type).filter((t) => !current.includes(t));
        return extras.length ? [...current, ...extras] : current;
      });
    } catch (cause) { setStyleNote((cause as Error).message); }
    finally { setStyleBusy(false); }
  }, []);

  const openStyle = async () => {
    setShowStyle((v) => !v);
    setStyleNote('');
    if (!showStyle) await refreshStyle(docType);
  };

  /** Learn from the live document text; never reads any file off disk. */
  const learnFromCurrentDocument = async () => {
    if (!docType) { setStyleNote('请先选择文稿类型'); return; }
    if (styleDraftText.trim().length < 120) {
      setStyleNote('请在下方粘贴一段你认可的定稿（至少 120 字）');
      return;
    }
    setStyleBusy(true); setStyleNote('');
    try {
      const label = docIdentity?.title || '定稿';
      const data = await learnStyleFromDraft(docType, styleDraftText, label);
      setStyleNote(`已从定稿提取 ${data.learned} 条，写入 ${data.written} 条到「${docType}」。`);
      await refreshStyle(docType);
    } catch (cause) { setStyleNote((cause as Error).message); }
    finally { setStyleBusy(false); }
  };

  const previewStyleBrief = async () => {
    if (!docType) { setStyleNote('请先选择文稿类型'); return; }
    setStyleBusy(true);
    try {
      const data = await styleBrief(docType);
      setStyleNote(data.brief.empty
        ? `「${docType}」尚无风格记忆，写作时不会注入任何风格建议。`
        : `当前注入的建议（仅作参考，可忽略）：\n${data.brief.text}`);
      // The brief and the entry list load on separate paths; keep them in sync
      // so the panel never shows a populated preview above "no memory yet".
      void refreshStyle(docType);
    } catch (cause) { setStyleNote((cause as Error).message); }
    finally { setStyleBusy(false); }
  };

  /**
   * Turn the author's own hand edits into style rules in one click.
   *
   * The diff already splits changes by origin, so this needs no extra request:
   * anything tagged `by: 'human'` is the author's own hand, which is exactly the
   * evidence a style profile wants. AI hops are dropped — feeding those back
   * would teach the model its own voice.
   */
  const handEdits = useMemo(
    () => (timeline?.changes ?? []).filter((c) => c.by === 'human' && c.segments.some((s) => s.op !== 'equal')),
    [timeline],
  );

  const learnFromHandEdits = async () => {
    if (!docType) { setHandLearnNote('请先在上方选择文稿类型，手改记录才能归到对应文风'); return; }
    if (!handEdits.length) { setHandLearnNote('还没有可学习的手改记录。手动改几处正文后再来。'); return; }
    setStyleBusy(true); setHandLearnNote('');
    try {
      const label = docIdentity?.title || '手改记录';
      const data = await learnStyleFromEdits(
        docType,
        handEdits.map((c) => ({ by: c.by, segments: c.segments })),
        label,
      );
      setHandLearnNote(data.learned
        ? `已从 ${handEdits.length} 段手改提取 ${data.learned} 条，写入 ${data.written} 条到「${docType}」。`
          + (data.written < data.learned ? '\n其余为已有词条，按权重合并，未覆盖你手工维护的规则。' : '')
        : `这 ${handEdits.length} 段手改里没有可归纳的措辞规则（长段改写跨度太大，不作为用词规则）。`);
      await refreshStyle(docType);
    } catch (cause) { setHandLearnNote((cause as Error).message); }
    finally { setStyleBusy(false); }
  };

  const toggleTier = (tier: TierKey) => {
    setTiers((current) => {
      const next = current.includes(tier) ? current.filter((item) => item !== tier) : [...current, tier];
      localStorage.setItem('evidence-writer:tiers:v3', JSON.stringify(next));
      return next;
    });
  };

  /**
   * Reload conflict groups.
   *
   * Failure is swallowed on purpose: conflict detection is advisory, and a pane that
   * refuses to show its cards because an optional check failed is worse than one
   * that shows cards without the banner.
   */
  const refreshConflicts = useCallback(async (scoped?: number) => {
    try {
      const data = await getConflicts(scoped);
      setConflicts(data.conflicts ?? []);
    } catch {
      setConflicts([]);
    }
  }, []);

  /**
   * Record a manual ruling on a conflict group.
   *
   * Only the two non-committal actions are offered in the pane. The web app can
   * declare which verdict wins, but on a narrow screen that is one tap away from
   * silently overwriting a judgement — "keep both" and "dismiss" record that the
   * author looked without asserting which side is right.
   */
  const ruleConflict = async (group: ConflictGroup, action: ConflictAction) => {
    const scoped = project?.id ?? draftId;
    if (!scoped) { setError('该项目未绑定文档，无法裁定冲突'); return; }
    setBusy('verify'); setError(''); setMessage('');
    try {
      const data = await resolveConflict({ draftId: scoped, key: group.key, action });
      if (!data.ok) { setError(data.error || '裁定失败'); return; }
      setMessage(action === 'keep_both' ? '已标记保留两说' : '已忽略该冲突');
      await refreshConflicts(scoped);
      if (conflicts.length <= 1) setShowConflicts(false);
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  /**
   * One-line account of how the verdict was reached, mirroring the web panel.
   *
   * The web panel has always shown this; the add-in only said "核验完成", which left the
   * author unable to tell a genuine absence of evidence from a search that never ran,
   * or a local hit from a web fallback. Each clause answers a question the author
   * would otherwise have to ask: how much evidence, how much was discarded, did it
   * use the manuscript itself, how many passages were examined, was the web consulted,
   * and did any MCP source fail.
   */
  const describeVerify = (response: VerifyResponse): string => {
    const cards = response.evidenceCards ?? [];
    const independent = cards.filter((card) => !card.selfReference).length;
    const considered = response.passagesConsidered ?? [];
    const webHits = considered.filter((item) => item.sourceKind === 'web').length;
    const search = response.search;
    const parts: string[] = [];
    if (response.verdict) parts.push(VERDICT_LABEL[response.verdict] ?? response.verdict);
    parts.push(`独立证据 ${independent}`);
    if ((response.rejected?.length ?? 0) > 0) parts.push(`丢弃 ${response.rejected?.length}`);
    if (independent < cards.length) parts.push(`本稿自引 ${cards.length - independent}`);
    if (considered.length > 0) parts.push(`已查 ${considered.length}${webHits ? `（联网 ${webHits}）` : ''}`);
    if (search?.rewritten?.length) parts.push(`改写 ${Math.min(search.rewritten.length, 4)} 角度`);
    if (search?.semanticHits) parts.push(`语义召回 ${search.semanticHits}`);
    // External tiers are gated: "0 external snippets" may mean "never asked", which is
    // a different problem from "asked and got nothing". Say which one happened.
    const gate = search?.externalGate;
    if (gate) {
      if (!gate.consulted) parts.push(`未问外部（${gate.reason.slice(0, 18)}）`);
      else if (!search?.mcp?.length) parts.push('已问外部 · 无可用来源');
    }
    if (search?.mcp?.length) {
      const hits = search.mcp.reduce((sum, item) => sum + (item.hits ?? 0), 0);
      const failures = search.mcp.filter((item) => item.error).length;
      parts.push(`外部 ${search.mcp.length} 源 ${hits} 命中${failures ? ` · ${failures} 源异常` : ''}`);
    }
    if (response.cache?.hit) parts.push('缓存命中');
    return parts.join(' · ');
  };

  const runVerify = async () => {
    // Fall back to the paragraph under the caret. A click inside text collapses
    // the selection, and "select a sentence then press verify" must not read as
    // a dead button in that very common case.
    const target = selection || caretParagraphText();
    if (!target) { setError('请先在 Word 中选中要核验的句子'); return; }
    setBusy('verify');
    setError(''); setMessage(''); setResult(null); setVerifyNote('');
    // Verification and proofreading share one column; whichever ran last owns it.
    setProofIssues(null); setProofNote('');
    try {
      // A whole paragraph is a poor verification unit: the model has to find one
      // passage supporting every clause at once, gives up, and every candidate is
      // dropped as "passageId not in the supplied evidence set" — measured on the
      // 47-character paragraph in the sandbox, 0 cards from 6 hits, where the same
      // text split in two yields cards. Split long input on sentence enders and
      // verify each clause, then merge: same request, but each claim is the size
      // the retriever and the model are actually built for.
      const clauses = splitClaims(target);
      if (clauses.length <= 1) {
        const response = await verifyClaim(target, verifyOptions());
        setResult(response);
        setVerifyNote(describeVerify(response));
        setMessage(describeVerify(response));
      } else {
        const responses = await Promise.all(
          clauses.map((clause) => verifyClaim(clause, verifyOptions()).catch(() => null)),
        );
        const ok = responses.filter((item): item is VerifyResponse => Boolean(item));
        if (!ok.length) throw new Error('核验失败：所有分句都未能完成');
        // The card list is what the author reads, so it is the union across
        // clauses. Verdict is the worst of them: a paragraph is only as safe as
        // its weakest clause.
        const merged: VerifyResponse = {
          ...ok[0],
          verdict: worstVerdict(ok.map((item) => item.verdict)),
          evidenceCards: ok.flatMap((item) => item.evidenceCards ?? []),
          rejected: ok.flatMap((item) => (item.rejected ?? []) as never[]),
        };
        setResult(merged);
        const note = `${clauses.length} 个分句分别核验 · ${describeVerify(merged)}`;
        setVerifyNote(note);
        setMessage(note);
      }
      setReasonOpen(false);
      void refreshConflicts(project?.id ?? draftId ?? undefined);
    } catch (cause) {
      setError((cause as Error).message);
    } finally { setBusy(null); }
  };

  /**
   * Proofread the selection (or the paragraph under the caret).
   *
   * Runs against the text only: no retrieval, no citation, so it is fast and
   * never comes back empty for lack of a source. The neighbouring text is sent
   * along read-only because half the defects worth catching are cross-sentence —
   * a figure that drifted, a term that changed.
   */
  const runProofread = async () => {
    const target = selection || caretParagraphText();
    if (!target) { setError('请先选中要校对的文字，或把光标放进某个段落'); return; }
    setBusy('proof');
    setError(''); setMessage('');
    setResult(null); setProofIssues(null); setStructures([]); setFormulations([]); setProofNote(''); setAppliedIssues([]); setSelectedIssues([]); setShowSoftProof(false);
    setProofScope('selection');
    try {
      const ctx = await getSelectionContext(600);
      const response = await proofreadText(target, {
        ...(ctx.before ? { contextBefore: ctx.before } : {}),
        ...(ctx.after ? { contextAfter: ctx.after } : {}),
        // Same switch as verification: if the author turned web off, formulations
        // are not checked and the UI says so rather than implying they passed.
        includeWeb: webEnabled,
        ...(draftId ? { draftId } : {}),
        ...(docType ? { docType } : {}),
      });
      if (!response.ok) { setError(response.error || '校对失败'); return; }
      const issues = response.issues ?? [];
      const found = response.formulations ?? [];
      setProofIssues(issues);
      setStructures([]);
      setFormulations(found);
      const hard = issues.filter((issue) => !isSoftProofKind(issue.kind)).length;
      const soft = issues.length - hard;
      const parts = [
        hard ? `需改 ${hard} 处` : '未发现文字问题',
        soft ? `建议删 ${soft} 处` : '',
        found.length ? `表述待核 ${found.length} 处` : '',
        response.dropped ? `${response.dropped} 处无法定位已略过` : '',
      ].filter(Boolean);
      const note = `校对完成：${parts.join(' · ')}${response.formulationNote ? `（${response.formulationNote}）` : ''}`;
      setProofNote(note);
      setMessage(note);
    } catch (cause) {
      setError((cause as Error).message);
    } finally { setBusy(null); }
  };

  /** Proofread the whole body, one paragraph at a time, into the same card column. */
  const runProofreadDocument = async () => {
    setBusy('proofdoc');
    setError(''); setMessage('');
    setResult(null); setProofIssues(null); setStructures([]); setFormulations([]); setProofNote(''); setAppliedIssues([]); setSelectedIssues([]); setShowSoftProof(false);
    setProofScope('document');
    try {
      const text = await getDocumentText();
      if (!text.trim()) { setError('文档为空，没有可校对的内容'); return; }
      const response = await proofreadDocument(text, {
        includeWeb: webEnabled,
        ...(draftId ? { draftId } : {}),
        ...(docType ? { docType } : {}),
      });
      if (!response.ok) { setError(response.error || '全文校对失败'); return; }
      const issues = response.issues ?? [];
      const found = response.formulations ?? [];
      const parsedStructures = response.structures ?? [];
      setProofIssues(issues);
      setStructures(parsedStructures);
      setFormulations(found);
      const hard = issues.filter((issue) => !isSoftProofKind(issue.kind)).length;
      const soft = issues.length - hard;
      const parts = [
        hard ? `需改 ${hard} 处` : '未发现文字问题',
        soft ? `建议删 ${soft} 处` : '',
        parsedStructures.length ? `结构建议 ${parsedStructures.length} 条` : '',
        found.length ? `表述待核 ${found.length} 处` : '',
        response.dropped ? `${response.dropped} 处无法定位已略过` : '',
      ].filter(Boolean);
      const note = `全文校对：${response.paragraphs ?? 0} 段，${parts.join(' · ')}${response.formulationNote ? `（${response.formulationNote}）` : ''}`;
      setProofNote(note);
      setMessage(note);
    } catch (cause) {
      setError((cause as Error).message);
    } finally { setBusy(null); }
  };

  /**
   * Apply one proofreading fix.
   *
   * Replaces the offending span only, by string match, so the surrounding
   * sentence is untouched. A span that no longer matches exactly once is refused
   * rather than guessed at — after an earlier fix, offsets shift, and editing the
   * wrong match would corrupt the sentence silently.
   */
  const applyProofIssue = async (issue: ProofIssue) => {
    setBusy('proof'); setError(''); setMessage('');
    try {
      const done = await replaceTextInDocument(issue.original, issue.suggestion);
      if (!done) {
        setError('原文已变化或该处不唯一，未替换。请重新校对。');
        return;
      }
      setAppliedIssues((current) => [...current, `${issue.kind}-${issue.offset}`]);
      // Already applied, so it must leave the batch selection; otherwise the
      // "已选 N" count keeps promising a fix that has already happened.
      setSelectedIssues((current) => current.filter((k) => k !== `${issue.kind}-${issue.offset}`));
      setMessage(`已替换：${issue.original} → ${issue.suggestion}`);
      // The document moved, so the cached issues are now stale; re-read the
      // selection but keep the cards, which still describe what was reported.
      void refreshSelection();
    } catch (cause) {
      setError((cause as Error).message);
    } finally { setBusy(null); }
  };

  /**
   * Adopt a formulation suggestion.
   *
   * Goes through the same string-match replace as a proofreading fix, so the
   * same safety applies: a span that is no longer unique is refused rather than
   * edited at a guess. A formulation suggestion is the model's, not a source's —
   * the sources only told us the wording was unsettled — so the button is an
   * offer, never automatic.
   */
  const applyFormulation = async (finding: FormulationFinding) => {
    if (!finding.corrected) return;
    setBusy('proof'); setError(''); setMessage('');
    try {
      const done = await replaceTextInDocument(finding.text, finding.corrected);
      if (!done) { setError('原文已变化或该处不唯一，未替换。请重新核对。'); return; }
      setFormulations((current) => current.filter((f) => !(f.kind === finding.kind && f.offset === finding.offset)));
      setMessage(`已替换：${finding.text} → ${finding.corrected}`);
      void refreshSelection();
    } catch (cause) {
      setError((cause as Error).message);
    } finally { setBusy(null); }
  };

  /**
   * Apply every ticked proofreading fix.
   *
   * Runs back to front by offset. Each `replaceTextInDocument` locates its span
   * by string match, and changing an earlier span can turn a later one from
   * unique to ambiguous (or shift nothing at all, since the match is by text not
   * position). Working from the end of the document backwards means an edit never
   * moves the ground under a fix that has not run yet.
   *
   * Failures are kept ticked and reported together: a partial success that
   * silently drops the rest is the worst outcome, because the author has no way
   * to know the document is half-fixed.
   */
  const applySelectedIssues = async () => {
    if (!proofIssues || !selectedIssues.length) return;
    const key = (issue: ProofIssue) => `${issue.kind}-${issue.offset}`;
    const chosen = proofIssues
      .filter((issue) => selectedIssues.includes(key(issue)) && !appliedIssues.includes(key(issue)))
      .sort((a, b) => b.offset - a.offset);
    if (!chosen.length) { setMessage('所选条目均已采纳'); return; }

    setBusy('proof'); setError(''); setMessage('');
    const done: string[] = [];
    const failed: ProofIssue[] = [];
    try {
      for (const issue of chosen) {
        const replaced = await replaceTextInDocument(issue.original, issue.suggestion)
          .catch(() => false);
        if (replaced) done.push(key(issue));
        else failed.push(issue);
      }
      if (done.length) setAppliedIssues((current) => [...current, ...done]);
      // Keep the failures ticked so a retry is one click, not a re-selection.
      setSelectedIssues(failed.map(key));
      if (failed.length) {
        setError(`${failed.length} 处未能替换（原文已变化或该处不唯一）：`
          + failed.slice(0, 3).map((f) => f.original).join('、')
          + (failed.length > 3 ? ' 等' : ''));
      }
      if (done.length) setMessage(`已采纳 ${done.length} 处修改`);
      if (done.length) void refreshSelection();
    } catch (cause) {
      setError((cause as Error).message);
    } finally { setBusy(null); }
  };

  /**
   * Rewrite the selection.
   *
   * `directive` comes from 问AI when the instruction reads as a rewrite. Without
   * it the panel's own instruction box is used, which is the path the dedicated
   * action took before it was folded in.
   */
  const runPolish = async (directive?: string) => {
    if (!selection) { setError('请先选中要改写的段落'); return; }
    setBusy('polish'); setError(''); setMessage('');
    try {
      const data = await polishText(selection, {
        instruction: (directive ?? instruction) || undefined,
        ...(draftId ? { draftId } : {}),
        ...(docType ? { docType } : {}),
      });
      const text = data.text || '';
      if (!text) { setError(data.error || data.warning || '改写结果为空'); return; }
      setResult({ ok: true, claim: selection, verdict: 'qualify', evidenceCards: data.evidenceCards ?? [] });
      setMessage(`改写完成：${text.slice(0, 120)}${text.length > 120 ? '…' : ''}（请在下方回填）`);
      setAction('write');
      setInstruction(text);
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  /**
   * Continue after the selection.
   *
   * `directive` is accepted for symmetry with runPolish — 问AI routes here when
   * the instruction reads as "keep writing". The continuation service derives its
   * direction from the surrounding text, so the directive is not sent; it is
   * named in the signature so a future option (tone, length) has somewhere to go.
   */
  const runContinue = async (_directive?: string) => {
    if (!selection) { setError('请先选中续写位置附近的文字'); return; }
    setBusy('continue'); setError(''); setMessage('');
    try {
      const ctx = await getSelectionContext();
      const data = await continueText(ctx.before || ctx.selection, ctx.after, {
        ...(draftId ? { draftId } : {}),
        ...(docType ? { docType } : {}),
      });
      if (!data.applied || !data.text) { setError(data.warning || data.error || '续写未通过证据回验，未生成'); return; }
      setResult({ ok: true, claim: ctx.selection, verdict: 'qualify', evidenceCards: data.evidenceCards ?? [] });
      setMessage('续写已生成，请在下方选择插入位置');
      setAction('write');
      setInstruction(data.text);
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const runAsk = async (question: string) => {
    if (!question.trim()) return;
    // One entry point, three outcomes. The intent is read from the instruction,
    // and the label is echoed into the thread so the author can see how it was
    // understood — a misread is then obvious rather than mystifying.
    const intent = detectIntent(question);
    if (intent === 'polish') { await runPolish(question); return; }
    if (intent === 'continue') { await runContinue(question); return; }

    setBusy('ask'); setError('');
    // Echo the passage the question is about. The thread outlives the selection —
    // the author moves the cursor while reading — so a bare question later reads as
    // if it came from nowhere.
    const carried = askWithoutSelection ? '' : selection;
    const shownQuestion = carried
      ? `针对选段「${carried.slice(0, 120)}${carried.length > 120 ? '…' : ''}」：${question}`
      : question;
    setMessages((current) => [...current, { role: 'user', content: shownQuestion }]);
    try {
      const data = await askQuestion(question, {
        selectionText: carried || undefined,
        messages: messages.slice(-6),
        ...verifyOptions(),
      });
      // Report what backs the answer, and how many citations the guard threw out.
      // A silently dropped citation looks the same as one that was never offered.
      const count = data.evidenceCards?.length ?? 0;
      const rejectedCount = Array.isArray((data as { rejected?: unknown[] }).rejected)
        ? (data as { rejected: unknown[] }).rejected.length
        : 0;
      const suffix = count > 0
        ? `\n\n（可回验证据 ${count} 条${rejectedCount ? `，剔除 ${rejectedCount} 条无法回验的引用` : ''}）`
        : '';
      const body = data.answer || data.warning || '（无答案）';
      // Style is a NOTE appended to the answer, never a rewritten answer: the
      // author keeps the model's words and decides separately whether to align.
      const styleSuffix = data.styleNote
        ? `\n\n（文风参考 · ${data.styleDocType || docType}：${data.styleNote}）`
        : '';
      setMessages((current) => [...current, { role: 'assistant', content: `${body}${suffix}${styleSuffix}` }]);
      if (count > 0) {
        // Merge, newest first: each question contributes its own evidence and the
        // cards from earlier questions stay inspectable.
        setResult((current) => ({
          ok: true,
          claim: selection,
          verdict: current?.verdict ?? 'qualify',
          evidenceCards: [...(data.evidenceCards ?? []), ...(current?.evidenceCards ?? [])],
        }));
      }
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  /**
   * Generate a co-written edit and hold it as a pending proposal.
   *
   * The previous flow handed the text to the generic write-back panel, which asked
   * the author to choose a landing position again after they had already chosen one.
   * Here the target is fixed by `mode` when the request goes out, the original stays
   * on screen for comparison, and accepting applies it during a single step.
   */
  const runCowrite = async (mode: WriteMode = 'replace') => {
    if (!instruction.trim()) { setError('请先填写改写指令'); return; }
    setBusy('cowrite'); setError(''); setMessage(''); setPendingEdit(null);
    try {
      // Re-read the live document. The author may have kept editing while composing
      // the instruction, and rewriting a stale selection silently discards their work.
      const ctx = await getSelectionContext();
      if (mode === 'replace' && !ctx.selection) { setError('替换模式需要先选中文字'); return; }
      if (mode === 'replace' && cowriteSnapshot && ctx.selection !== cowriteSnapshot) {
        // The original text moved or changed. Rewriting now would target something the
        // author never saw, so stop and let them re-select rather than guess.
        setError('选中的文字已变化，请重新选中后再改写');
        return;
      }
      const data = await cowrite({
        instruction: instruction.trim(),
        selection: ctx.selection,
        contextBefore: ctx.before,
        contextAfter: ctx.after,
        mode,
        ...verifyOptions(),
      });
      if (!data.ok || !data.text) {
        setError(data.error || data.refusal || data.warning || '人机双写未生成内容');
        return;
      }
      // Only publish cards when the rewrite actually cited something. The old call
      // always set verdict 'qualify', which put a fabricated 部分印证 badge in the
      // column for a result that carried no verdict at all.
      const cited = data.evidenceCards ?? [];
      if (cited.length > 0) {
        setResult({ ok: true, claim: ctx.selection, verdict: 'qualify', evidenceCards: cited });
      }
      setPendingEdit({
        text: data.text,
        original: ctx.selection,
        mode,
        evidenceCount: data.evidenceCards?.length ?? 0,
        ...(data.warning ? { warning: data.warning } : {}),
      });
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  /** Apply the pending edit exactly where the request targeted. */
  const acceptPendingEdit = async () => {
    if (!pendingEdit) return;
    setBusy('write'); setError(''); setMessage('');
    try {
      if (pendingEdit.mode === 'replace') {
        await replaceSelectionIfUnchanged(pendingEdit.text, pendingEdit.original);
      } else {
        await applyWrite(pendingEdit.text, pendingEdit.mode);
      }
      setMessage('已写入 Word 文档');
      setPendingEdit(null);
      setAction(null);
      setInstruction('');
      await refreshSelection();
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const writeBackText = async (mode: WriteMode) => {
    const text = instruction.trim();
    if (!text) { setError('没有可回填的文字'); return; }
    setBusy('write'); setError(''); setMessage('');
    try {
      if (mode === 'replace') {
        await replaceSelectionIfUnchanged(text, selection);
      } else {
        await applyWrite(text, mode);
      }
      setMessage('已写入 Word 文档');
      setAction(null);
      setInstruction('');
      await refreshSelection();
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const writeBackVerdict = async () => {
    if (!result?.verdict) return;
    setBusy('write'); setError('');
    try {
      const lines = [
        `判定：${VERDICT_LABEL[result.verdict]}`,
        result.reason ? `理由：${result.reason}` : '',
        ...(result.evidenceCards ?? []).map((card, index) => {
          const caveat = card.sourceKind === 'web' ? '【联网·需人工复核】' : card.sourceKind === 'mcp' ? '【外部MCP·仅供比对】' : '';
          return `${caveat}证据 ${index + 1}：${card.path} · ${cardSource(card)} · “${card.quote.slice(0, 160)}”`;
        }),
      ].filter(Boolean);
      const record = await markSelection(result.verdict, lines.join('\n'));
      setMarks((previous) => [...previous, record]);
      setMessage('已写入高亮与批注');
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const clear = async () => {
    if (marks.length === 0) return;
    setBusy('write');
    try {
      await clearMarks(marks);
      setMarks([]);
      setMessage('已清除本插件写入的高亮与批注');
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  /** Bind the open document to a project, creating one if nothing matches. */
  const bindProject = async () => {
    if (!docIdentity) return;
    setProjectBusy(true); setProjectNote(''); setError('');
    try {
      const result = await resolveProject({
        ...(docIdentity.path ? { sourcePath: docIdentity.path } : {}),
        title: docIdentity.title,
        create: true,
      });
      setProject(result.project ?? null);
      if (result.project) {
        setProjectNote(result.created
          ? `已新建项目「${result.project.title}」，可在网页端上传项目级材料`
          : `已关联到已有项目「${result.project.title}」`);
      }
    } catch (cause) {
      setError((cause as Error).message);
    } finally { setProjectBusy(false); }
  };

  /** Detach the document. Materials stay in the web UI: nothing is deleted here. */
  const unbindProject = async () => {
    if (!project) return;
    setProjectBusy(true); setProjectNote(''); setError('');
    try {
      await detachProject(project.id);
      setProject(null);
      setProjectNote('已解除关联。项目与材料仍保留在网页端。');
    } catch (cause) {
      setError((cause as Error).message);
    } finally { setProjectBusy(false); }
  };

  /** Sandbox only: prove highlight/comment/clear work without calling a model. */
  const plainMarkDemo = async (verdict: Verdict, withMark: boolean) => {
    setError(''); setMessage('');
    if (!withMark) { await clear(); return; }
    if (!selection) { setError('请先在沙箱文档中选中一段文字'); return; }
    setBusy('write');
    try {
      const record = await markSelection(verdict, `判定：${VERDICT_LABEL[verdict]}（沙箱演练，未调用模型）`);
      setMarks((previous) => [...previous, record]);
      setMessage(`已写入高亮与批注：${VERDICT_LABEL[verdict]}（沙箱演练）`);
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  const adopt = async (card: EvidenceCardView) => {
    const replacement = card.suggestion || result?.suggestion?.text || '';
    if (!replacement) { setError('这条证据没有可用的修改建议'); return; }
    setBusy('write'); setError('');
    try {
      await replaceSelectionIfUnchanged(replacement, selection);
      await setSuggestionStatus(card.id, 'accepted').catch(() => undefined);
      setMessage('已采纳该证据的修改建议');
      await refreshSelection();
    } catch (cause) { setError((cause as Error).message); } finally { setBusy(null); }
  };

  /**
   * Mark a suggestion as not wanted, without touching the document.
   *
   * The pane had no way to do this: a suggestion the author had judged wrong stayed
   * looking unresolved forever, and the only alternative was adopting text they did
   * not want. Recording the decision also keeps it out of the next verification's
   * attention, which is what the web panel's 忽略 button does.
   */
  const dismissSuggestion = async (card: EvidenceCardView) => {
    const next = card.suggestionStatus === 'dismissed' ? 'pending' : 'dismissed';
    setError('');
    try {
      await setSuggestionStatus(card.id, next).catch(() => undefined);
      setResult((current) => current ? {
        ...current,
        evidenceCards: (current.evidenceCards ?? []).map((item) => (
          item.id === card.id ? { ...item, suggestionStatus: next } : item
        )),
      } : current);
      setMessage(next === 'dismissed' ? '已忽略该建议' : '已取消忽略');
    } catch (cause) { setError((cause as Error).message); }
  };

  /** Scroll a freshly opened panel into view; it sits below the selection block. */
  const actionPanelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!action) return;
    // Let the panel mount first, then bring it into view. Without this, opening
    // 人机双写 or 问AI on a tall selection changed nothing on screen — the panel
    // rendered below the fold and the click looked ignored.
    const handle = window.setTimeout(() => {
      actionPanelRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }, 60);
    return () => window.clearTimeout(handle);
  }, [action]);

  const runAction = (key: Action) => {
    setError(''); setMessage('');
    if (key === 'verify') { setAction(null); void runVerify(); return; }
    // 校对 has no instruction panel either: it reads the text and reports. Opening
    // a panel would leave the author with nothing to type into it.
    if (key === 'proof') { setAction(null); void runProofread(); return; }
    setAction((current) => current === key ? null : key);
    // 问AI and 人机双写 own the card column while they are open.
    //
    // Leaving the previous verification's cards in place made the column read as a
    // result of the current action — the author would see 核验 verdicts next to a
    // freshly generated rewrite and assume they applied to it. Clearing the result
    // leaves the column empty until the new action produces its own evidence.
    if (key === 'ask' || key === 'cowrite') {
      setResult(null);
    }
    if (key === 'ask') setMessages([]);
    if (key === 'cowrite') {
      setInstruction('');
      setPendingEdit(null);
      // Snapshot the selection as the panel opens; runCowrite compares against it.
      void getSelectionText().then((text) => {
        setCowriteSnapshot(text);
        // With nothing selected only "append" is valid; leave the others selected and
        // the submit button looks active but the request is rejected on arrival.
        setWriteMode(text ? 'replace' : 'append');
      }).catch(() => setCowriteSnapshot(''));
    }
  };

  return (
    <div className={`shell ${hostKind}`}>
      {/*
        Layout: .shell is the grid (see styles.css). In the plain shell it has two
        tracks — the document and the pane — and the two children below are the
        two cells. In Word the document is absent and the pane takes the single
        track. The pane is NOT inside the conditional: nesting it there once left
        the Word task pane rendering a bare header and nothing else.
      */}
      {hostKind === 'plain' && (
        <div id="plain-host" className="plain-host">
          <p className="sandbox-tip">
            浏览器沙箱 · 交互与 Word 内完全一致（Office.js 由本地文档模拟）。
            在下方文字中划选一句 → 右侧自动检索并核验。
          </p>
        </div>
      )}
      <main className="app">
      {/*
        No product masthead. The pane lives inside Word, where the user already
        knows which tool they opened; a title and tagline only pushed the working
        content (selection, verdict, cards) below the fold. The connection dot
        survives inside the settings strip, which is where its state belongs.
      */}
      {hostError && (
        <section className="panel host-error">
          <h2>宿主未就绪</h2>
          <p className="notice err">{hostError}</p>
          <p className="note">
            面板功能暂时不可用。若在 Word 中打开，请确认是桌面版 Word 且版本较新；
            也可在浏览器中打开 <code>/word-addin/taskpane.html?shell=plain</code> 先验证服务端。
          </p>
        </section>
      )}

      {!hostError && !ready && (
        <p className="note">正在连接 Word 宿主…</p>
      )}

      {/*
        Configuration lives in one collapsed strip. Connection, tier switches and
        project binding are set once and then rarely touched, while the cards below
        are read on every selection — so the chrome must not push them down.
      */}
      <section className="panel config-panel">
        <button className="link" onClick={() => setShowSettings((value) => !value)}>
          <span className={`dot ${connected === true ? 'on' : connected === false ? 'off' : ''}`} />
          {showSettings ? '收起设置' : '连接与检索设置'}
          <span className="config-summary">
            {tiers.map((tier) => TIER_LABEL[tier]).join('/')}
            {webEnabled ? ' · 联网兜底' : ''}
          </span>
        </button>
        {showSettings && (
          <div className="settings">
            <label htmlFor="apiBase">Evidence Writer 服务地址</label>
            <input id="apiBase" value={apiInput} onChange={(event) => setApiInput(event.target.value)} />
            <button onClick={() => void testConnection(apiInput.trim())}>测试连接</button>
            <p className={connected ? 'note' : 'note warn'}>{connectionNote || '尚未测试连接'}</p>
            <label className="setting-label">参与的来源（影响核验与检索）</label>
            <div className="tier-chips">
              {(['project', 'general', 'mcp', 'sag', 'web'] as TierKey[]).map((tier) => (
                <button
                  key={tier}
                  type="button"
                  className={`tier-chip ${tiers.includes(tier) ? 'active' : ''}`}
                  onClick={() => toggleTier(tier)}
                >{TIER_LABEL[tier]}</button>
              ))}
            </div>
            <label className="checkbox-row" htmlFor="webVerify">
              <input
                id="webVerify" type="checkbox" checked={webEnabled}
                onChange={(event) => {
                  setWebEnabled(event.target.checked);
                  localStorage.setItem('evidence-writer.webVerify', event.target.checked ? '1' : '0');
                }}
              />
              允许联网核查兜底（最低优先级）
            </label>
            <p className="note">
              服务端搜索：{webService ? (webService.enabled ? `已启用 · ${webService.provider}` : '未启用') : '未探测'}
            </p>
            <p className="note">出处显示真实文件名；MCP 与联网仅作参考，需人工复核。</p>
          </div>
        )}
      </section>

      <section className="panel project-panel">
        <div className="row">
          <h2>当前文档 · 项目</h2>
          <div className="row-tight">
            {project
              ? <span className="pill on">{`已关联 · ${project.documentCount} 篇`}</span>
              : <span className="pill">未关联</span>}
            <button
              className="link"
              disabled={hostKind === 'none' || timelineBusy}
              title="查看 AI 写入与你的手改分别改了什么"
              onClick={() => void openTimeline()}
            >{timelineBusy ? '对比中…' : '版本对比'}</button>
            <button className="link" onClick={() => setShowProject((value) => !value)}>
              {showProject ? '收起' : '详情'}
            </button>
          </div>
        </div>
        {/* Document type is the ONLY style control in the add-in. Selecting one
            makes the web service inject that type's memory as advice into 校对/问AI/双写. */}
        <div className="row-tight style-select-row">
          <label htmlFor="doc-type-select">文稿类型</label>
          <select
            id="doc-type-select"
            value={docType}
            onChange={(event) => selectDocType(event.target.value)}
          >
            <option value="">（不套用风格）</option>
            {docTypes.map((type) => <option key={type} value={type}>{type}</option>)}
          </select>
          <button className="link" onClick={() => void openStyle()}>
            {showStyle ? '收起风格' : '风格记忆'}
          </button>
        </div>
        {showTimeline && (
          <div className="timeline-panel">
            <div className="row-tight">
              <span className="note">红色＝你手改 · 绿色＝AI 写入 · 同一处修改前后对照</span>
              <button className="link" onClick={() => void refreshTimeline()}>刷新</button>
              <button className="link" onClick={() => setShowTimeline(false)}>收起</button>
            </div>
            {/* The shortcut from "I keep making this edit" to "stop making it".
                Placed at panel level because it consumes every hand-edit hop at
                once, and states the count so pressing it is never a blind bet. */}
            {handEdits.length > 0 && (
              <div className="hand-learn-row">
                <span className="note">
                  {docType
                    ? `这 ${handEdits.length} 段手改可归纳为「${docType}」的文风`
                    : `这 ${handEdits.length} 段手改可归纳为文风，先选文稿类型`}
                </span>
                <button
                  className="proof-apply"
                  disabled={styleBusy || !docType}
                  onClick={() => void learnFromHandEdits()}
                >{styleBusy ? '处理中…' : '转成风格词条'}</button>
              </div>
            )}
            {/* Kept separate from styleNote: this panel renders whether or not the
                style panel is open, so the outcome has to be reported here. */}
            {handLearnNote && <pre className="style-note">{handLearnNote}</pre>}
            {timeline && timeline.changes.length === 0 && (
              <p className="note">还没有版本记录。AI 写入或你手动改过正文后，这里会逐段显示改了什么。</p>
            )}
            {timeline?.changes.map((change, index) => (
              <div key={`${change.fromId}-${change.toId}-${index}`} className={`timeline-hop ${change.by}`}>
                <div className="timeline-hop-head">
                  <span className="pill">{change.by === 'ai' ? 'AI 写入' : '你手改'}</span>
                  <span className="note">
                    +{change.stats.added} / −{change.stats.removed} 字
                    {change.reason ? ` · ${change.reason}` : ''}
                  </span>
                </div>
                <div className="timeline-diff">
                  {change.segments.filter((seg) => seg.op !== 'equal').map((seg, si) => (
                    <span key={si} className={`diff-${seg.op}`}>{seg.text}</span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
        {showStyle && (
          <div className="style-panel">
            <div className="row-tight">
              <span className="pill">风格记忆 · {docType || '未选类型'}</span>
              <button className="link" disabled={styleBusy} onClick={() => void refreshStyle(docType)}>刷新</button>
              <button className="link" disabled={styleBusy || !docType} onClick={() => void previewStyleBrief()}>预览注入的建议</button>
            </div>
            <p className="note">
              风格存在网页端，按文稿类型积累；这里只选择类型。校对/问AI/双写时作为建议注入，
              改不改由你决定。可粘贴一段你认可的定稿，自动提取术语与文风。
            </p>
            <textarea
              className="style-draft-input"
              placeholder="粘贴一段你认可的定稿（至少 120 字），从中学习该类型的措辞风格…"
              value={styleDraftText}
              onChange={(event) => setStyleDraftText(event.target.value)}
              rows={4}
            />
            <div className="actions wrap">
              <button disabled={styleBusy || !docType} onClick={() => void learnFromCurrentDocument()}>
                {styleBusy ? '处理中…' : '从定稿学习'}
              </button>
            </div>
            {styleNote && <pre className="style-note">{styleNote}</pre>}
            {styleEntries.length === 0 ? (
              <p className="note">该类型还没有风格记忆。可从定稿学习，或在网页端手工维护词条。</p>
            ) : (
              <div className="style-entry-list">
                {styleEntries.map((entry) => (
                  <div key={entry.id} className="style-entry">
                    <span className={`style-cat cat-${entry.category}`}>{
                      { term: '用语', banned: '禁用', sentence: '句法', example: '例句' }[entry.category]
                    }</span>
                    <span className="style-surface" title={entry.surface}>{entry.surface}</span>
                    {entry.value && <span className="style-value">{entry.value}</span>}
                    <span className="style-src">{entry.source === 'manual' ? '手工' : entry.source === 'diff' ? '手改' : '定稿'}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {showProject && (
        <>
        <p className="path" title={docIdentity?.path || ''}>
          {docIdentity
            ? (docIdentity.path || `${docIdentity.title}（尚未保存）`)
            : '正在读取文档信息…'}
        </p>
        {project ? (
          <>
            <p className="note">
              项目「{project.title}」· 材料 {project.documentCount} 篇 / {project.passageCount} 段
              · 核验时「项目库」一档即来自这里
            </p>
            <div className="actions wrap">
              <button className="ghost" disabled={projectBusy} onClick={() => void unbindProject()}>
                解除关联
              </button>
              <button className="ghost" disabled={projectBusy} onClick={() => void refreshProject()}>
                刷新状态
              </button>
            </div>
            <p className="note">
              在网页端打开「项目」页上传本项目材料，索引完成后此处数字会自动更新。
            </p>
          </>
        ) : (
          <>
            <p className="note">
              把当前文档纳入项目库后，就能在网页端为它上传项目级材料（合同、年报、底稿等），
              核验时会优先使用这些材料。
            </p>
            <div className="actions wrap">
              <button
                disabled={projectBusy || !docIdentity}
                onClick={() => void bindProject()}
              >
                {projectBusy ? '处理中…' : '纳入项目库'}
              </button>
              <button className="ghost" disabled={projectBusy} onClick={() => void refreshProject()}>
                刷新状态
              </button>
            </div>
            {docIdentity && !docIdentity.path && (
              <p className="note warn">
                文档尚未保存，无法建立路径关联。请先保存为 .docx 再纳入项目库。
              </p>
            )}
          </>
        )}
        {projectNote && <p className="notice ok">{projectNote}</p>}
        </>
        )}
      </section>

      {/*
        Layout priority: the evidence result is what the author reads, so the
        selection + verdict + cards sit at the top. Configuration panels
        (connection, project binding) are collapsible and start collapsed once a
        connection is known, because they used to push the cards below the fold.
      */}
      <section className="panel selection-panel">
        <div className="row">
          <h2>选中文字</h2>
          <button className="ghost" onClick={() => void refreshSelection()}>刷新选区</button>
        </div>
        <div className="selection">
          {selection
            || (caretText
              ? <span className="selection-caret-hint">光标所在段落：{caretText}</span>
              : (hostKind === 'plain' ? '请在左侧沙箱文档中选中一段文字，或把光标放进某个段落' : '请在 Word 中选中一段文字，或把光标放进某个段落'))}
        </div>
        <div className="action-bar">
          {ACTIONS.map((item) => (
            <button
              key={item.key}
              type="button"
              title={item.title}
              className={`action-chip ${action === item.key ? 'active' : ''}`}
              // 问AI works with nothing selected; everything else needs text under
              // the cursor, which is either a real selection or the paragraph the
              // caret is in. The ask exemption is written exactly as
              // tests/cowrite-parity expects.
              disabled={busy !== null || (item.key === 'ask' ? false : !selection && !caretText)}
              onClick={() => runAction(item.key)}
            >{item.label}</button>
          ))}
          {/* 全文校对 is a peer of 校对, not a lesser action tucked underneath: same
              verb, different scope. It shares the chip styling so the row reads as
              one set of choices, and it needs no selection because it reads the
              body — hence its own disabled rule rather than the shared one. */}
          <button
            type="button"
            className={`action-chip ${busy === 'proofdoc' ? 'active' : ''}`}
            title="校对整篇文档，问题以证据卡片呈现"
            disabled={busy !== null}
            onClick={() => void runProofreadDocument()}
          >{busy === 'proofdoc' ? '全文校对中…' : '全文校对'}</button>
        </div>
        {hostKind === 'plain' && (
          <div className="sandbox-tools">
            <button
              className="ghost"
              disabled={busy !== null || !selection}
              title="不调用模型，直接验证高亮与批注回写链路"
              onClick={() => void plainMarkDemo('support', true)}
            >演练：高亮+批注</button>
            <button
              className="ghost"
              disabled={busy !== null || marks.length === 0}
              onClick={() => void plainMarkDemo('support', false)}
            >清除标记</button>
          </div>
        )}
      </section>

      {result && (
        <section className="panel result-panel">
          <div className="verdict-head">
            <span className={`badge ${result.verdict ?? 'unclear'}`}>
              {VERDICT_LABEL[result.verdict ?? 'unclear']}
            </span>
            {result.epistemicStatus && EPISTEMIC_LABEL[result.epistemicStatus] && (
              <span className={`pill ${EPISTEMIC_LABEL[result.epistemicStatus].cls}`}>
                {EPISTEMIC_LABEL[result.epistemicStatus].label}
              </span>
            )}
            {(() => {
              // Objective strength comes from verifiable signals (exact quote,
              // independent source), unlike the model's own confidence score.
              // The leading card carries the rating: a verification that returned
              // cards is only as strong as the best of them.
              const card = result.evidenceCards?.[0];
              const strength = card ? sourceStrength(card) : null;
              return strength ? <span className={`strength ${strength.className}`}>{strength.label}</span> : null;
            })()}
          </div>
          {/* The reasoning is long by nature — it is a legal argument, not a label.
              The web panel keeps it out of the verdict block entirely and lets the
              evidence cards carry the detail; here it stays available but collapsed.
              Rendering it open was what made a single verification read as a wall of
              prose before the author could see any verdict at all. */}
          {(result.reason || result.conditions) && (
            <button
              className="reason-toggle"
              aria-expanded={reasonOpen}
              onClick={() => setReasonOpen((value) => !value)}
              title={reasonOpen ? '收起判定理由' : '展开判定理由与适用条件'}
            >
              <span className="reason-preview">
                {reasonOpen ? '判定理由与适用条件' : (result.reason ?? result.conditions ?? '').slice(0, 46)}
                {!reasonOpen && ((result.reason ?? result.conditions ?? '').length > 46 ? '…' : '')}
              </span>
              <span className="card-caret">{reasonOpen ? '▾' : '▸'}</span>
            </button>
          )}
          {reasonOpen && (
            <>
              {result.reason && <p className="reason">{result.reason}</p>}
              {result.conditions && (
                <div className="condition-box">
                  <span className="condition-label">适用条件</span>
                  <p>{result.conditions}</p>
                </div>
              )}
            </>
          )}
          <div className="actions">
            <button disabled={busy !== null} onClick={() => void writeBackVerdict()}>高亮并写入批注</button>
            <button className="ghost" disabled={busy !== null || marks.length === 0} onClick={() => void clear()}>清除标记</button>
          </div>
        </section>
      )}

      {/* The card column belongs to verification. When 问AI or 人机双写 is open it is
          either empty (nothing verified yet) or holds the previous sentence's cards,
          and in both cases it pushes the panel the author is actually using off
          screen. It returns as soon as that panel closes. */}
      <section className={`panel cards-panel${action === 'ask' || action === 'cowrite' ? ' cards-panel-hidden' : ''}`}>
        {(() => {
          // Order by relevance alone, strongest first.
          //
          // Verdict direction must never influence this: a passage that contradicts
          // the claim is exactly as relevant as one that supports it, and burying
          // counter-evidence below supportive cards would bias every review. The
          // earlier sort grouped by the weak/strong flag first, which also demoted a
          // strongly-related contradiction below an unrelated agreement.
          const cards = result?.evidenceCards ?? [];
          // Relevance decides order; verdict and source only decide what is shown.
          // Keeping those concerns apart means the number on screen always explains
          // the position, whatever filters are active.
          const ranked = [...cards].sort((a, b) => (b.relevance ?? 0) - (a.relevance ?? 0));
          const strong = ranked.filter((card) => !card.lowRelevance);
          const weak = ranked.filter((card) => card.lowRelevance);
          // Map a card onto one of the four filter buckets.
          //
          // The backend reports local library hits as sourceKind 'local', which is not
          // one of the buckets, so every card of that kind failed the includes() test
          // and the column rendered empty while the counts above said six existed.
          // A local hit also carries its tier when it has one; fall back to 通用库.
          const cardTierKey = (card: EvidenceCardView): string => {
            const tier = card.tier ?? card.sourceKind ?? 'general';
            if (tier === 'sag') return 'mcp';
            if (tier === 'local') return card.tier === 'project' ? 'project' : 'general';
            return tier;
          };
          // Show weakest-only results rather than an empty column.
          //
          // A sentence with no strongly-matching evidence produced six cards, all flagged
          // lowRelevance, and the default view (strong only) drew nothing while the
          // summary above counted five 部分印证. "可用 0 条 · 弱相关 6 条" plus an empty
          // list reads as a broken panel, not as "we found only loose matches", and the
          // author has to discover the toggle to see anything at all.
          const weakOnly = strong.length === 0 && weak.length > 0;
          const shown = showWeakCards || weakOnly ? ranked : strong;
          const bySource = shown.filter((card) => sourceFilter.includes(cardTierKey(card)));
          const visible = verdictFilter === 'all'
            ? bySource
            : bySource.filter((card) => card.verdict === verdictFilter);
          // Card ids that appear in any conflict group, so the row itself can say so.
          // The banner names the problem for the set; without this the author still has
          // to cross-reference which of the rows are implicated.
          const conflictedCardIds = new Set(
            conflicts.flatMap((group) => group.cards.map((card) => card.id)),
          );
          // A banner reading "16 组判定冲突" over a result that itself has none is
          // alarming and misleading. The store-wide count covers every sentence ever
          // verified, so it is narrowed here to the groups that involve the cards on
          // screen; the full list is still reachable from the conflict panel.
          const onScreenIds = new Set(cards.map((card) => card.id));
          const visibleConflicts = conflicts.filter(
            (group) => group.cards.some((card) => onScreenIds.has(card.id)),
          );
          const verdictCounts = {
            support: ranked.filter((card) => card.verdict === 'support').length,
            contradict: ranked.filter((card) => card.verdict === 'contradict').length,
            qualify: ranked.filter((card) => card.verdict === 'qualify').length,
            unclear: ranked.filter((card) => card.verdict === 'unclear').length,
          };
          /** Cards whose cited source changed after the citation was made. */
          const staleCount = ranked.filter((card) => card.stale).length;

          return (
            <>
              {/* Panel head, transcribed from web/src/panels.tsx (EvidencePanel):
                  an eyebrow + count, then a source filter strip, then the verdict
                  summary strip. The count is of what is actually listed, so it
                  agrees with the number of rows below it. */}
              <div className="panel-head evidence-head">
                <div className="head-title">
                  <span className="eyebrow">{proofIssues ? 'PROOFREADING' : 'EVIDENCE CARDS'}</span>
                  {/* The heading follows the mode: a column of 错别字 cards under
                      "证据卡片" would read as failed fact checks. */}
                  {proofIssues ? (
                    <h2>校对卡片 <span className="head-count">{proofIssues.length}</span></h2>
                  ) : (
                    <h2>证据卡片 <span className="head-count">{ranked.length}</span></h2>
                  )}
                </div>
                {searching && <Spinner label="" />}
              </div>

              {/* Proofread mode: a defect tally replaces the verdict strip, because
                  "支持 0 / 存疑 0" says nothing about a misplaced comma. */}
              {proofIssues && (
                <>
                  {proofNote && <div className="verify-note">{proofNote}</div>}
                  {proofIssues.length > 0 && (
                    <div className="proof-strip">
                      <span className="source-filter-label">类型</span>
                      {countProofKinds(hardIssues).map(([kind, count]) => (
                        <span key={kind} className={`proof-chip ${PROOF_KIND_META[kind].tone}`}>
                          {PROOF_KIND_META[kind].label} {count}
                        </span>
                      ))}
                      {softIssues.length > 0 && (
                        <span className="proof-chip unclear">建议删 {softIssues.length}</span>
                      )}
                    </div>
                  )}
                  {/* Batch bar. Scoped to hard defects only: a "全选" here must
                      never adopt optional cuts the author has not looked at. */}
                  {hardIssues.length > 0 && (() => {
                    const live = hardIssues.filter((i) => !appliedIssues.includes(`${i.kind}-${i.offset}`));
                    const pending = live.filter((i) => selectedIssues.includes(`${i.kind}-${i.offset}`));
                    const allTicked = live.length > 0 && pending.length === live.length;
                    return (
                      <div className="proof-batch">
                        <label className="proof-batch-toggle">
                          <input
                            type="checkbox"
                            checked={allTicked}
                            disabled={busy !== null || live.length === 0}
                            onChange={() => setSelectedIssues((current) => {
                              const soft = current.filter((k) => softIssues.some((i) => `${i.kind}-${i.offset}` === k));
                              return allTicked ? soft : [...soft, ...live.map((i) => `${i.kind}-${i.offset}`)];
                            })}
                          />
                          <span>{allTicked ? '取消全选' : '全选必改'}</span>
                        </label>
                        <span className="proof-batch-count">
                          已选 {pending.length} / {live.length} 处
                        </span>
                        <button
                          className="proof-apply"
                          disabled={busy !== null || pending.length === 0}
                          onClick={() => void applySelectedIssues()}
                        >一键采纳{pending.length > 0 ? `（${pending.length}）` : ''}</button>
                      </div>
                    );
                  })()}
                  {proofIssues.length === 0 && (
                    <p className="note">未发现错别字、语法、标点、用词或数据不一致的问题。</p>
                  )}
                  {hardIssues.map((issue) => {
                    const meta = PROOF_KIND_META[issue.kind];
                    const key = `${issue.kind}-${issue.offset}`;
                    const applied = appliedIssues.includes(key);
                    const ticked = selectedIssues.includes(key);
                    return (
                      <article key={key} className={`card v-${meta.tone}${applied ? ' proof-applied' : ''}${ticked ? ' proof-ticked' : ''}`}>
                        <div className="card-head">
                          {/* The tick box leads the row: with a batch action above,
                              the reader needs to see what is in scope without
                              hunting for a control at the far right. */}
                          <input
                            type="checkbox"
                            className="proof-tick"
                            checked={ticked}
                            disabled={busy !== null || applied}
                            aria-label={`选择此修改：${issue.original} → ${issue.suggestion}`}
                            onChange={() => setSelectedIssues((current) => (
                              current.includes(key) ? current.filter((k) => k !== key) : [...current, key]
                            ))}
                          />
                          <span className={`badge ${meta.tone}`}>
                            <span className="badge-icon">{meta.icon}</span>
                            {meta.label}
                          </span>
                          <span className={`pill severity-${issue.severity}`}>
                            {PROOF_SEVERITY_LABEL[issue.severity]}
                          </span>
                          {proofScope === 'document' && (
                            <span className="pill">§{issue.paragraph}</span>
                          )}
                          <span className="card-caret-spacer" />
                          {applied && <span className="review-pill accepted">已采纳</span>}
                        </div>

                        {/* The defect itself, as it appears in the manuscript, with the
                            replacement directly beneath. Side by side was rejected: at
                            ~400px both halves wrap and the diff becomes unreadable. */}
                        <p className="proof-diff">
                          <del>{issue.original}</del>
                          <ins>{issue.suggestion}</ins>
                        </p>

                        {issue.reason && (
                          <p className="stance-note">
                            <span className="eyebrow">问题说明</span>
                            {issue.reason}
                          </p>
                        )}

                        <div className="proof-actions">
                          <button
                            className="ghost small"
                            disabled={busy !== null || applied}
                            onClick={() => void applyProofIssue(issue)}
                          >{applied ? '已替换' : '替换原文'}</button>
                          <button
                            className="ghost small"
                            disabled={busy !== null || applied}
                            onClick={() => setAppliedIssues((current) => [...current, key])}
                          >忽略</button>
                        </div>
                      </article>
                    );
                  })}

                  {/* Optional cuts live behind a disclosure. They are not defects:
                      showing them at full weight next to a typo implies the author
                      is wrong for keeping a stylistic choice. */}
                  {softIssues.length > 0 && (
                    <div className={`soft-proof-block ${showSoftProof ? 'open' : ''}`}>
                      <button
                        type="button"
                        className="soft-proof-toggle"
                        aria-expanded={showSoftProof}
                        onClick={() => setShowSoftProof((value) => !value)}
                      >
                        <span className="conflict-caret">{showSoftProof ? '▾' : '▸'}</span>
                        建议删 · {softIssues.length} 处可选精简
                        <span className="pill">非错误</span>
                      </button>
                      {showSoftProof && (
                        <>
                          <p className="note">这些是可删的套话与重复，不影响正确性。采纳后在 Word 中以修订痕迹呈现，可逐条拒绝。</p>
                          <div className="proof-batch">
                            <label className="proof-batch-toggle">
                              <input
                                type="checkbox"
                                checked={softIssues.every((i) => appliedIssues.includes(`${i.kind}-${i.offset}`) || selectedIssues.includes(`${i.kind}-${i.offset}`))}
                                disabled={busy !== null}
                                onChange={(event) => setSelectedIssues((current) => {
                                  const hard = current.filter((k) => hardIssues.some((i) => `${i.kind}-${i.offset}` === k));
                                  const keys = softIssues
                                    .filter((i) => !appliedIssues.includes(`${i.kind}-${i.offset}`))
                                    .map((i) => `${i.kind}-${i.offset}`);
                                  const allTicked = keys.every((k) => current.includes(k));
                                  return allTicked ? hard : [...hard, ...keys];
                                })}
                              />
                              <span>全选建议删</span>
                            </label>
                            <button
                              className="proof-apply"
                              disabled={busy !== null || !softIssues.some((i) => selectedIssues.includes(`${i.kind}-${i.offset}`) && !appliedIssues.includes(`${i.kind}-${i.offset}`))}
                              onClick={() => void applySelectedIssues()}
                            >采纳勾选的精简</button>
                          </div>
                          {softIssues.map((issue) => {
                            const meta = PROOF_KIND_META[issue.kind];
                            const key = `${issue.kind}-${issue.offset}`;
                            const applied = appliedIssues.includes(key);
                            const ticked = selectedIssues.includes(key);
                            return (
                              <article key={key} className={`card v-${meta.tone} proof-soft${applied ? ' proof-applied' : ''}${ticked ? ' proof-ticked' : ''}`}>
                                <div className="card-head">
                                  <input
                                    type="checkbox"
                                    className="proof-tick"
                                    checked={ticked}
                                    disabled={busy !== null || applied}
                                    aria-label={`选择此精简：${issue.original} → ${issue.suggestion}`}
                                    onChange={() => setSelectedIssues((current) => (
                                      current.includes(key) ? current.filter((k) => k !== key) : [...current, key]
                                    ))}
                                  />
                                  <span className={`badge ${meta.tone}`}>
                                    <span className="badge-icon">{meta.icon}</span>
                                    {meta.label}
                                  </span>
                                  {proofScope === 'document' && <span className="pill">§{issue.paragraph}</span>}
                                  <span className="card-caret-spacer" />
                                  {applied && <span className="review-pill accepted">已采纳</span>}
                                </div>
                                <p className="proof-diff">
                                  <del>{issue.original}</del>
                                  <ins>{issue.suggestion}</ins>
                                </p>
                                {issue.reason && <p className="stance-note"><span className="eyebrow">说明</span>{issue.reason}</p>}
                              </article>
                            );
                          })}
                        </>
                      )}
                    </div>
                  )}

                  {/* Structural advice is read-only: there is no replacement span
                      to apply, so the card deliberately has no tick box and no
                      "采纳" button. The author moves the paragraphs themselves. */}
                  {structures.length > 0 && (
                    <>
                      <div className="formulation-divider">
                        <span className="eyebrow">结构建议 · 需手工调整</span>
                      </div>
                      {structures.map((item) => {
                        const key = `s-${item.kind}-${item.offset}`;
                        const meta = STRUCTURE_META[item.kind];
                        return (
                          <article key={key} className="card v-unclear proof-structure">
                            <div className="card-head">
                              <span className="badge unclear">
                                <span className="badge-icon">{meta.icon}</span>
                                {meta.label}
                              </span>
                              <span className="pill">§{item.paragraph}</span>
                              <span className="card-caret-spacer" />
                              <span className="review-pill">仅建议</span>
                            </div>
                            <p className="formulation-text">{item.anchor}</p>
                            <p className="formulation-suggest">
                              <span className="eyebrow">建议动作</span>
                              {item.suggestion}
                            </p>
                            {item.reason && (
                              <p className="stance-note"><span className="eyebrow">原因</span>{item.reason}</p>
                            )}
                          </article>
                        );
                      })}
                    </>
                  )}

                  {/* Formulation cards come last: they are advisory, and the
                      author's first job is the concrete defects above.
                      A contradicted formulation is the one card in this pane
                      that can be factually wrong, so it gets its own colour and
                      the source it disagrees with, inline. */}
                  {formulations.length > 0 && (
                    <>
                      <div className="formulation-divider">
                        <span className="eyebrow">表述核对 · 依据权威来源</span>
                      </div>
                      {formulations.map((finding) => {
                        const meta = FORMULATION_META[finding.kind];
                        const key = `f-${finding.kind}-${finding.offset}`;
                        return (
                          <article key={key} className={`card v-${finding.contradicted ? 'contradict' : 'unclear'}`}>
                            <div className="card-head">
                              <span className={`badge ${finding.contradicted ? 'contradict' : 'unclear'}`}>
                                <span className="badge-icon">{meta.icon}</span>
                                {meta.label}
                              </span>
                              <span className="pill">
                                {finding.contradicted ? '表述不一致' : '待人工核对'}
                              </span>
                              <span className="card-caret-spacer" />
                            </div>

                            <p className="formulation-text">{finding.text}</p>
                            {finding.corrected && (
                              <p className="formulation-suggest">
                                <span className="eyebrow">建议表述</span>
                                {finding.corrected}
                              </p>
                            )}

                            <p className="stance-note">
                              <span className="eyebrow">核对结果</span>
                              {finding.reason}
                            </p>

                            {finding.sources.length > 0 && (
                              <div className="formulation-sources">
                                <span className="eyebrow">参照来源</span>
                                {finding.sources.map((source) => (
                                  <a
                                    key={source.url}
                                    className="formulation-source"
                                    href={source.url}
                                    target="_blank"
                                    rel="noreferrer"
                                    title={source.url}
                                  >
                                    <span className={`grade-badge grade-${source.grade}`}>
                                      {SOURCE_GRADE_LABEL[source.grade]}
                                    </span>
                                    <span className="source-text">{source.title || source.url}</span>
                                  </a>
                                ))}
                              </div>
                            )}

                            {finding.corrected && (
                              <div className="proof-actions">
                                <button
                                  className="ghost small"
                                  disabled={busy !== null}
                                  onClick={() => void applyFormulation(finding)}
                                >采用建议表述</button>
                              </div>
                            )}
                          </article>
                        );
                      })}
                    </>
                  )}
                </>
              )}

              {!proofIssues && !cards.length && hits.length > 0 && (
                <>
                  {/* Candidates have no verdicts yet, so the summary strip above
                      would be four zeroes. What the reader needs instead is which
                      libraries answered: tierBreakdown names them, and without it
                      an all-local list and a mixed list look identical.
                      tests/candidate-merge.test.ts pins this. */}
                  <div className="verify-note">{tierBreakdown(hits)} · 未核验</div>
                  <p className="note">下方为检索候选（未调用模型）。点「核验」获取判定与理由。</p>
                </>
              )}

              {/* Conflicts lead the column: they describe the evidence SET, not one card,
                  so burying them beside individual rows would misrepresent the problem as
                  a per-card detail. Collapsed to one line until opened, since the banner
                  must not push the cards it is warning about off screen. */}
              {visibleConflicts.length > 0 && (
                <div className={`conflict-block ${showConflicts ? 'open' : ''}`}>
                  <button
                    className="conflict-banner"
                    aria-expanded={showConflicts}
                    onClick={() => setShowConflicts((current) => !current)}
                    title="同一论断出现不一致判定，需人工复核"
                  >
                    <span className="conflict-icon">!</span>
                    <span className="conflict-text">
                      检测到 {visibleConflicts.length} 组判定冲突
                      <small>
                        {visibleConflicts.filter((group) => group.severity === 'high').length > 0
                          ? `含 ${visibleConflicts.filter((group) => group.severity === 'high').length} 组高优先级 · 需人工复核`
                          : '需人工复核'}
                      </small>
                    </span>
                    <span className="conflict-caret">{showConflicts ? '▾' : '▸'}</span>
                  </button>

                  {showConflicts && (
                    <div className="conflict-list">
                      {conflicts.map((group) => (
                        <article key={group.key} className={`conflict-item ${group.severity}`}>
                          <div className="conflict-item-head">
                            <span className={`severity ${group.severity}`}>
                              {group.severity === 'high' ? '高' : '中'}
                            </span>
                            <span className="conflict-claim">{group.claim}</span>
                          </div>
                          <p className="conflict-reason">{group.reason}</p>
                          <div className="conflict-verdicts">
                            {group.verdicts.map((verdict) => (
                              <span key={verdict} className={`badge ${verdict}`}>
                                {VERDICT_LABEL[verdict as Verdict] ?? verdict} × {group.counts[verdict] ?? 0}
                              </span>
                            ))}
                          </div>
                          <div className="conflict-cards">
                            {group.cards.slice(0, 3).map((card) => (
                              <div key={`${group.key}-${card.id}`} className="conflict-card-row">
                                <span className={`badge ${card.verdict}`}>
                                  {VERDICT_LABEL[card.verdict as Verdict] ?? card.verdict}
                                </span>
                                <span className="conflict-quote">
                                  {(card.quote ?? '').slice(0, 60)}{(card.quote?.length ?? 0) > 60 ? '…' : ''}
                                </span>
                              </div>
                            ))}
                            {group.cards.length > 3 && (
                              <p className="note">另有 {group.cards.length - 3} 张相关卡片</p>
                            )}
                          </div>
                          {(project?.id ?? draftId) ? (
                            <div className="conflict-actions">
                              <button
                                className="ghost small"
                                disabled={busy !== null || !group.verdicts.length}
                                onClick={() => void ruleConflict(group, 'keep_both')}
                              >保留两说</button>
                              <button
                                className="ghost small"
                                disabled={busy !== null}
                                onClick={() => void ruleConflict(group, 'dismiss')}
                              >忽略</button>
                            </div>
                          ) : (
                            <p className="note">该项目未绑定文档，暂不可裁定</p>
                          )}
                        </article>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Pinned above the counts, as on the web panel: this answers "what did
                  the verifier actually do", which is a different question from "how
                  many cards of each verdict came back". */}
              {verifyNote && <div className="verify-note">{verifyNote}</div>}

              {/* A cited source that has since been re-indexed no longer says what it
                  said when it was cited. Silence here would present a stale quote as
                  current evidence. */}
              {staleCount > 0 && (
                <div className="stale-banner">⚠ {staleCount} 条引用的来源已变更，建议重新核验</div>
              )}

              {/* Order matches web/src/panels.tsx: source filter strip first, then
                  the verdict summary strip. Flipping them put the filter the author
                  reaches for less often above the one that answers "how many
                  contradictions are there". */}
              {cards.length > 0 && (
                <div className="source-filter-strip">
                  <span className="source-filter-label">来源</span>
                  {([['project', '项目库'], ['general', '通用库'], ['mcp', 'MCP'], ['web', '联网']] as const).map(([tier, label]) => (
                    <button
                      key={tier}
                      className={`source-chip ${sourceFilter.includes(tier) ? 'active' : ''}`}
                      aria-pressed={sourceFilter.includes(tier)}
                      onClick={() => {
                        setSourceFilter((current) => {
                          const next = current.includes(tier)
                            ? current.filter((item) => item !== tier)
                            : [...current, tier];
                          // An empty selection would hide every card and look like a
                          // failed verification; keep at least the one just toggled.
                          const final = next.length > 0 ? next : [tier];
                          localStorage.setItem('evidence-writer:card-sources', JSON.stringify(final));
                          return final;
                        });
                      }}
                    >{label}</button>
                  ))}
                </div>
              )}

              {/* Verdict summary doubles as the filter. Counts first, because the
                  question is "how many contradictions are there", and clicking is the
                  obvious next move once the number is visible. The icon disc is the
                  same glyph the card badges use, so a chip and the cards it filters
                  share one visual key. */}
              {cards.length > 0 && (
                <div className="summary-strip">
                  {(['contradict', 'support', 'qualify', 'unclear'] as Verdict[]).map((verdict) => (
                    <button
                      key={verdict}
                      className={`summary-chip ${verdict} ${verdictFilter === verdict ? 'selected' : ''}`}
                      aria-pressed={verdictFilter === verdict}
                      onClick={() => {
                        const next = verdictFilter === verdict ? 'all' : verdict;
                        setVerdictFilter(next);
                        localStorage.setItem('evidence-writer:verdict-filter', next);
                      }}
                    >
                      <span className="chip-icon">{VERDICT_META[verdict]?.icon ?? '?'}</span>
                      <span className="chip-count">{verdictCounts[verdict]}</span>
                      <span className="chip-label">{VERDICT_LABEL[verdict]}</span>
                    </button>
                  ))}
                </div>
              )}

              {/* An empty filtered view must not read as "verification found nothing".
                  Both filters persist in localStorage, so a source the author unticked
                  on an earlier sentence silently hides every card of that kind — and
                  the summary strip above still counts them, which looks contradictory
                  unless the reason is stated and undoable in one click. */}
              {cards.length > 0 && visible.length === 0 && (
                <div className="empty-filter">
                  <p className="note">
                    共 {cards.length} 张卡片，但被当前筛选隐藏了。
                  </p>
                  {/* Show which stage emptied the list. Without this the reader sees a
                      blank column and a count, and cannot tell a source filter from a
                      verdict filter — which differ in how they are cleared. */}
                  <p className="note" style={{ fontSize: '10px', opacity: 0.75 }}>
                    强相关 {strong.length} · 弱相关 {weak.length} · 来源筛选后 {bySource.length}
                    · 判定筛选后 {visible.length}（判定={verdictFilter}，来源={sourceFilter.join('/')}）
                  </p>
                  <button
                    className="ghost small"
                    onClick={() => {
                      setVerdictFilter('all');
                      setSourceFilter(['project', 'general', 'mcp', 'web']);
                      localStorage.setItem('evidence-writer:verdict-filter', 'all');
                      localStorage.setItem('evidence-writer:card-sources', JSON.stringify(['project', 'general', 'mcp', 'web']));
                    }}
                  >显示全部卡片</button>
                </div>
              )}

              {cards.length > 0 && visible.map((card, index) => {
                // Collapse only when there is more than one card: a single result has
                // nothing to compare against, so opening it saves a click.
                const collapsible = visible.length >= 2;
                const open = !collapsible || expandedCards.includes(card.id);
                const toggleCard = () => {
                  if (!collapsible) return;
                  setExpandedCards((current) => (
                    current.includes(card.id)
                      ? current.filter((id) => id !== card.id)
                      : [...current, card.id]
                  ));
                };
                return (
                <article
                  key={`card-${card.id}`}
                  // The verdict drives the left edge colour, as on the web panel. Without
                  // it every card carried the same accent stripe and the column could not
                  // be scanned for the one contradictory source among the agreements.
                  className={`card v-${card.verdict} ${card.lowRelevance ? 'weak' : ''} ${open ? '' : 'card-collapsed'}`}
                >
                  <div
                    className={`card-head${collapsible ? ' clickable' : ''}`}
                    role={collapsible ? 'button' : undefined}
                    tabIndex={collapsible ? 0 : undefined}
                    aria-expanded={collapsible ? open : undefined}
                    title={collapsible ? (open ? '收起' : '展开引文与操作') : undefined}
                    onClick={toggleCard}
                    onKeyDown={(event) => {
                      if (collapsible && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault();
                        toggleCard();
                      }
                    }}
                  >
                    {/* No index: the web panel leads with the verdict badge and has
                        never numbered its cards. The number was the pane's own idea and
                        gave a second column of chrome for no navigational gain. */}
                    {/* Collapsed rows carry three things only: the verdict, how well it
                        matches, and which library it came from. The pane is ~400px wide;
                        with the other five badges inline they wrapped to three rows, so a
                        "collapsed" card was as tall as an open one and the column could
                        not be scanned. Strength, self-reference and epistemic status move
                        below — they qualify a card the reader has already decided to read. */}
                    <span className={`badge ${card.verdict}`}>
                      <span className="badge-icon">{VERDICT_META[card.verdict]?.icon ?? '?'}</span>
                      {VERDICT_LABEL[card.verdict]}
                    </span>
                    {/* The one deliberate departure from web/src/panels.tsx, which
                        puts no score on a verified card. Here the card list is
                        ordered by relevance alone (never by verdict, so counter
                        evidence cannot sink below agreement), and an order the
                        reader cannot check is an order they have to trust. The
                        number stays, quiet and unboxed. tests/card-relevance-order
                        .test.ts pins this. */}
                    {typeof card.relevance === 'number' && (
                      <span className="relevance-score" title="与本句的措辞相关度，决定排序">
                        {Math.round(card.relevance * 100)}%
                      </span>
                    )}
                    {/* Same key the source filter uses, so the badge always names the
                        bucket the card is filed under. Two independent expressions here
                        meant a card could read 外部MCP while being filtered as 通用库. */}
                    <span className={`pill tier-${cardTierKey(card)}`}>
                      {TIER_LABEL[cardTierKey(card)] ?? '通用库'}
                    </span>
                    {/* The row order matches web/src/panels.tsx exactly: verdict,
                        tier, weak, self-ref, also-seen, epistemic, review. Two
                        independent orderings meant the same card put the same
                        chips in different places on each surface. */}
                    {card.lowRelevance && (
                      <span className="pill low-relevance" title="引文逐字存在，但与本句措辞重叠较弱；请自行判断是否采信">弱相关</span>
                    )}
                    {card.selfReference && (
                      <span className="pill self-ref" title="证据来自本稿自身，不能独立佐证，仅供比对">本稿自引</span>
                    )}
                    {(card.alsoSeenIn?.length ?? 0) > 0 && (
                      <span
                        className="pill also-seen"
                        title={card.alsoSeenIn!.map((entry) => `${entry.name}${entry.locator ? ` · ${entry.locator}` : ''}`).join('\n')}
                      >{card.alsoSeenIn!.length + 1} 源印证</span>
                    )}
                    {card.epistemicStatus && EPISTEMIC_LABEL[card.epistemicStatus] && (
                      <span className={`epistemic-pill ${EPISTEMIC_LABEL[card.epistemicStatus].cls}`}>
                        {EPISTEMIC_LABEL[card.epistemicStatus].label}
                      </span>
                    )}
                    {card.reviewStatus && card.reviewStatus !== 'pending' && (
                      <span className={`review-pill ${card.reviewStatus}`}>
                        {card.reviewStatus === 'accepted' ? '已采纳'
                          : card.reviewStatus === 'superseded' ? '已排除' : '已复核'}
                      </span>
                    )}
                    {collapsible && <span className="card-caret">{open ? '▾' : '▸'}</span>}
                  </div>

                  {open && (
                  <>
                  {/* Conflict notice, moved off the header row. The header is pinned to
                      one line at 400px; a fourth badge evicted the tier label. Here it
                      has room, and it sits above everything because it changes whether
                      any of the analysis below can be trusted. */}
                  {conflictedCardIds.has(card.id) && (
                    <p className="conflict-note">
                      <span className="pill conflict-pill">冲突</span>
                      同一论断在其他核验中判定不同，本条需人工复核
                    </p>
                  )}
                  {/* A self-referential card cannot independently support the claim. The
                      web panel states that in words on the open card; a pill alone was
                      too easy to read as just another category. */}
                  {card.selfReference && (
                    <p className="self-ref-warning">本稿自引 · 仅供比对，不能独立佐证</p>
                  )}

                  {/* The claim is what the card is evidence FOR. The web panel titles every
                      card with it; without it the quote below is an unattributed fragment
                      and the reader has to scroll up to remember what was verified. */}
                  {card.claim && <h3 className="card-claim">{card.claim}</h3>}

                  {/* Quote is capped so one verbose article cannot fill the pane. The
                      full text stays one click away; the card's job is to show the
                      matched clause, not to reproduce the statute. */}
                  <blockquote>
                    {expandedQuotes.includes(card.id) || card.quote.length <= QUOTE_PREVIEW
                      ? `“${card.quote}”`
                      : `“${card.quote.slice(0, QUOTE_PREVIEW).trimEnd()}…”`}
                  </blockquote>
                  {card.quote.length > QUOTE_PREVIEW && (
                    <button
                      className="link quote-toggle"
                      onClick={() => setExpandedQuotes((current) => (
                        current.includes(card.id)
                          ? current.filter((id) => id !== card.id)
                          : [...current, card.id]
                      ))}
                    >
                      {expandedQuotes.includes(card.id) ? '收起引用' : `展开全文（${card.quote.length} 字）`}
                    </button>
                  )}

                  {/* Why this passage matters to the claim is the single most useful line
                      on a card, so it sits directly under the quote. */}
                  {card.stanceNote && (
                    <p className="stance-note">
                      <span className="eyebrow">本条证据说明</span>
                      {card.stanceNote}
                    </p>
                  )}

                  {/* The objective basis for the strength rating. The pane showed only the
                      label ("证据强") with no reason, so the rating was an unfalsifiable
                      claim the author had to take on trust. */}
                  {card.strength && card.strength.reasons.length > 0 && (
                    <p className="strength-reasons">
                      <span className="eyebrow">证据强度依据 · {card.strength.label}</span>
                      {card.strength.reasons.join('；')}
                    </p>
                  )}

                  {!card.quoteExact && <p className="note warn">原文已变化，引用可能不再精确</p>}

                  {/* The strength rating is not repeated here as a chip. It already
                      appears as "证据强度依据 · 弱" immediately above, and a second
                      bare 弱 below it read as a separate verdict the reader had to
                      reconcile. web/src/panels.tsx shows it once, in that line. */}

                  {/* The source, as a target rather than a line of metadata. The web panel
                      renders a full-width button with the document name and a locator;
                      the pane printed a bare path, which read as debug output and gave
                      the reader nothing to click. */}
                  {card.sourceKind === 'web' && card.url ? (
                    <a
                      className="source-link"
                      href={card.url}
                      target="_blank"
                      rel="noreferrer"
                      title={card.url}
                    >
                      <span className="doc-icon">▤</span>
                      <span className="source-label">{sourceLabel(card)}</span>
                      <span className="pill">{cardLocation(card)}</span>
                      <span className="arrow">↗</span>
                    </a>
                  ) : (
                    <div className="source-link static" title={card.path}>
                      <span className="doc-icon">▤</span>
                      <span className="source-label">{sourceLabel(card)}</span>
                      <span className="pill">{cardLocation(card)}</span>
                    </div>
                  )}

                  {/* The heading locates the quote inside a long document; without it a
                      card is just an unattributed fragment. */}
                  {card.sourceHeading && (
                    <p className="card-locator">§ {card.sourceHeading}</p>
                  )}

                  {(card.alsoSeenIn?.length ?? 0) > 0 && (
                    <div className="also-seen-list">
                      <span className="eyebrow">另有 {card.alsoSeenIn!.length} 源返回同一段原文</span>
                      {card.alsoSeenIn!.map((entry) => (
                        <div key={`${entry.name}-${entry.path}`} className="also-seen-row">
                          <span className="also-seen-name">{entry.name}</span>
                          <span className="also-seen-locator" title={entry.path}>
                            {entry.locator || entry.path}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* The suggestion may live on the card or, for a response served
                      from cache, only at the top level. Reading one place meant a
                      cached verification rendered every card without its 改写建议
                      block even though the advice existed. */}
                  {(card.suggestion || result?.suggestion?.text) && (
                    <div className="suggestion">
                      <div className="suggestion-head">
                        {/* web: a fixed "改写建议" eyebrow. The pane had split this
                            into 模型建议 / 规则建议 / 改写建议, which is the one place
                            it was more informative than the web panel — but the point
                            of this pass is one visual language, so the fixed wording
                            wins and the origin moves into the tooltip instead. */}
                        <span
                          className="eyebrow"
                          title={card.suggestionSource === 'model' ? '由模型生成，需人工判断后采纳'
                            : card.suggestionSource === 'rule' ? '由规则生成' : undefined}
                        >改写建议</span>
                        {card.suggestionStatus === 'accepted' && <span className="review-pill accepted">已采纳</span>}
                        {card.suggestionStatus === 'dismissed' && <span className="review-pill muted">已忽略</span>}
                      </div>
                      <p>{card.suggestion || result?.suggestion?.text}</p>
                      <div className="suggestion-actions">
                        <button className="ghost small" disabled={busy !== null} onClick={() => void adopt(card)}>
                          采纳到正文
                        </button>
                        <button className="ghost small" disabled={busy !== null} onClick={() => void dismissSuggestion(card)}>
                          {card.suggestionStatus === 'dismissed' ? '取消忽略' : '忽略'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Audit line: where the quote sits and whether it is verbatim. The web
                      panel closes every card with it; its absence is why a quote that had
                      drifted from its source looked exactly like a faithful one. */}
                  <div className="card-foot">
                    <span>
                      {card.sourceKind === 'sag' || card.documentId === null
                        ? `MCP 行号引用 L${card.lineStart ?? 0}–${card.lineEnd ?? 0}`
                        : `offset ${card.offsetStart}–${card.offsetEnd}`}
                    </span>
                    <span>{card.stale ? card.staleReason : card.quoteExact ? '逐字引用' : '片段兜底'}</span>
                  </div>
                  </>
                  )}
                </article>
                );
              })}

              {!proofIssues && !cards.length && hits.length > 0 && hits.map((hit, index) => {
                // Candidates collapse on the same rule as verified cards. They were the
                // worst offender: before any verification ran, every candidate rendered
                // its full passage, so the column was several screens of text before the
                // author had seen a single relevance score.
                const hitKey = hit.passageId ?? -(index + 1);
                const hitCollapsible = hits.length >= 2;
                const hitOpen = !hitCollapsible || expandedCards.includes(hitKey);
                const toggleHit = () => {
                  if (!hitCollapsible) return;
                  setExpandedCards((current) => (
                    current.includes(hitKey)
                      ? current.filter((id) => id !== hitKey)
                      : [...current, hitKey]
                  ));
                };
                return (
                /* Transcribed from web/src/panels.tsx + .hit-card in
                   web/src/styles.css: a flex row of [body], where body stacks a
                   .hit-meta chip row over a plain paragraph of the passage. The
                   pane used to render candidates with the verified card's shell
                   (.card / .card-head / .source-link / blockquote), which made an
                   unverified candidate look like a verdict it did not have. */
                <article
                  key={`hit-${hit.passageId ?? index}`}
                  className={`hit-card${hit.derived ? ' reference-only' : ''}`}
                >
                  <div className="hit-body">
                    <div className="hit-meta">
                      <span className="pill">{TIER_LABEL[hitTierKey(hit)] ?? '通用库'}</span>
                      {typeof hit.relevance === 'number' && (
                        <span className="small muted" title="与本句的措辞相关度">
                          {Math.round(hit.relevance * 100)}%
                        </span>
                      )}
                      {hit.derived && <span className="hit-warning">派生副本</span>}
                      <a
                        className="mono"
                        href={hit.url || undefined}
                        target={hit.url ? '_blank' : undefined}
                        rel={hit.url ? 'noreferrer' : undefined}
                        title={hit.url || hit.path}
                        onClick={(event) => event.stopPropagation()}
                      >{hitSource(hit)}</a>
                    </div>
                    <p>
                      {expandedQuotes.includes(hitKey) || hit.text.length <= QUOTE_PREVIEW
                        ? hit.text
                        : `${hit.text.slice(0, QUOTE_PREVIEW).trimEnd()}…`}
                    </p>
                    {hit.text.length > QUOTE_PREVIEW && (
                      <button
                        className="text-link"
                        onClick={(event) => {
                          event.stopPropagation();
                          setExpandedQuotes((current) => (
                            current.includes(hitKey)
                              ? current.filter((id) => id !== hitKey)
                              : [...current, hitKey]
                          ));
                        }}
                      >
                        {expandedQuotes.includes(hitKey) ? '收起' : `展开全文（${hit.text.length} 字）`}
                      </button>
                    )}
                  </div>
                </article>
                );
              })}

              {cards.length > 0 && weak.length > 0 && (
                <button className="ghost wide" onClick={() => setShowWeakCards((value) => !value)}>
                  {showWeakCards ? `收起 ${weak.length} 条弱相关` : `显示 ${weak.length} 条弱相关（仅作对照）`}
                </button>
              )}

              {searching && (
                <div className="loading-row"><Spinner label="正在检索证据…" /></div>
              )}


              {!searching && !cards.length && !hits.length && (
                <p className="note">选中文字后会自动检索本地证据，无需点击。</p>
              )}
            </>
          );
        })()}
      </section>

      <div ref={actionPanelRef}>
      {action === 'cowrite' && (
        <section className="panel">
          <div className="row">
            <h2>人机双写</h2>
            <span className="source">{pendingEdit ? '待确认' : '选目标位置后生成'}</span>
          </div>

          {!pendingEdit && (
            <>
              {/* Show the target before the instruction, not after. The author needs to
                  know what the AI will see before deciding what to ask for. */}
              {selection ? (
                <div className="cowrite-selection">
                  <span className="pill">选区</span>
                  <span>{selection.length > 150 ? `${selection.slice(0, 150)}…` : selection}</span>
                </div>
              ) : (
                <div className="cowrite-selection muted">
                  <span className="pill">未选中</span>
                  <span>只能追加到文末</span>
                </div>
              )}

              <div className="cowrite-chips">
                {COWRITE_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    className={`chip ${instruction === preset ? 'active' : ''}`}
                    onClick={() => setInstruction(preset)}
                  >{preset}</button>
                ))}
              </div>

              <textarea
                className="instruction-input"
                placeholder="例如：把这段压缩成一句，并保留可回验的出处"
                value={instruction}
                onChange={(event) => setInstruction(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && instruction.trim()) {
                    event.preventDefault();
                    void runCowrite('replace');
                  }
                }}
              />

              {/* Target and submit on one line: choosing a position is the last step,
                  and separating it from the button made it easy to miss. */}
              <div className="cowrite-actions">
                <select
                  className="tool-select"
                  value={writeMode}
                  onChange={(event) => setWriteMode(event.target.value as WriteMode)}
                >
                  <option value="replace" disabled={!selection}>替换选中文字</option>
                  <option value="insert_after" disabled={!selection}>插到选区之后</option>
                  <option value="insert_before" disabled={!selection}>插到选区之前</option>
                  <option value="append">追加到文末</option>
                </select>
                <button
                  disabled={busy !== null || !instruction.trim()}
                  onClick={() => void runCowrite(writeMode)}
                >{busy === 'cowrite' ? 'AI 改写中…' : '让 AI 改'}</button>
              </div>

              <p className="note">AI 只改选区，选区外一律不动 · Ctrl+Enter 直接生成</p>
              <p className="note">AI 产出默认按「研究假设」处理，只有通过本地一手证据回验才标为可采信事实。</p>
            </>
          )}

          {pendingEdit && (
            <>
              {pendingEdit.original && pendingEdit.mode === 'replace' && (
                <div className="diff-block">
                  <span className="diff-label removed">原文</span>
                  <p className="diff-text removed">{pendingEdit.original}</p>
                </div>
              )}
              <div className="diff-block">
                <span className="diff-label added">
                  {pendingEdit.mode === 'replace' ? '改为' : '新增'}
                </span>
                <textarea
                  className="diff-text added editable"
                  value={pendingEdit.text}
                  onChange={(event) => setPendingEdit({ ...pendingEdit, text: event.target.value })}
                />
              </div>
              {/* State what the text is, not just that it was generated. An edit with no
                  verified citation is a hypothesis to check, and saying so is the point
                  of this tool. */}
              <p className={`pending-status ${pendingEdit.evidenceCount > 0 ? 'solid' : 'hypothesis'}`}>
                {pendingEdit.evidenceCount > 0
                  ? `可采信事实 · 已通过 ${pendingEdit.evidenceCount} 条本地证据回验`
                  : '研究假设 · 未通过独立证据回验，须人工核实后方可采用'}
              </p>
              {pendingEdit.warning && <p className="note warn">{pendingEdit.warning}</p>}
              <div className="actions wrap">
                <button disabled={busy !== null || !pendingEdit.text.trim()} onClick={() => void acceptPendingEdit()}>
                  {pendingEdit.mode === 'replace' ? '接受并替换' : '接受并插入'}
                </button>
                <button className="ghost" disabled={busy !== null} onClick={() => setPendingEdit(null)}>放弃</button>
                <button
                  className="ghost"
                  disabled={busy !== null || !instruction.trim()}
                  onClick={() => void runCowrite(pendingEdit.mode)}
                >重新生成</button>
              </div>
              <p className="note">写入位置：{pendingEdit.mode === 'replace' ? '替换选中区' : pendingEdit.mode === 'insert_after' ? '选中之后' : pendingEdit.mode === 'insert_before' ? '选中之前' : '文末'}</p>
            </>
          )}
        </section>
      )}

      {action === 'ask' && (
        <section className="panel">
          <div className="row">
            <h2>问AI · 提问 / 改写 / 续写</h2>
            {messages.length > 0 && (
              <button className="link" onClick={() => setMessages([])}>清空对话</button>
            )}
          </div>

          {/* The passage is context, not a citation. Showing it makes clear what the
              answer is grounded in; labelling that role stops the author from
              assuming the answer is quotable because the selection was sent. */}
          {selection && (
            <div className="ask-context">
              <div className="row">
                <span className="ask-context-label">选段 · 仅作背景，不作引用</span>
                {/* The author may want to ask a document-level question without the
                    passage colouring the answer. Clearing it here does not touch the
                    Word selection — only what this question carries. */}
                {askWithoutSelection ? (
                  <button className="link small" onClick={() => setAskWithoutSelection(false)}>恢复选段</button>
                ) : (
                  <button className="link small" onClick={() => setAskWithoutSelection(true)}>清除选段</button>
                )}
              </div>
              {!askWithoutSelection && (
                <p>{selection.length > 180 ? `${selection.slice(0, 180)}…` : selection}</p>
              )}
            </div>
          )}

          <div className="ask-log">
            {messages.length === 0 && (
              <p className="muted">
                {selection
                  ? '直接说要什么即可：「这段话证据是否充分」是提问，「改得更简洁」是改写，「接着写」是续写。'
                  : '先在文档中选中一段文字，再提问、要求改写，或让它接着写。'}
              </p>
            )}
            {messages.map((item, index) => (
              <div key={index} className={`ask-message ${item.role}`}>
                <span className="ask-role">{item.role === 'user' ? '你' : '证据助手'}</span>
                <p>{item.content}</p>
              </div>
            ))}
            {busy === 'ask' && (
              <div className="loading-row"><Spinner label="正在检索证据并作答…" /></div>
            )}
          </div>

          <AskBox busy={busy === 'ask'} onSubmit={(question) => void runAsk(question)} />
        </section>
      )}

      {action === 'write' && instruction && (
        <section className="panel">
          <h2>生成结果 · 回填到 Word</h2>
          <textarea
            className="instruction-input result-input"
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
          />
          <div className="actions wrap">
            <button disabled={busy !== null} onClick={() => void writeBackText('replace')}>替换选中区</button>
            <button disabled={busy !== null} onClick={() => void writeBackText('insert_after')}>插到选中后</button>
            <button disabled={busy !== null} onClick={() => void writeBackText('insert_before')}>插到选中前</button>
            <button disabled={busy !== null} onClick={() => void writeBackText('append')}>追加文末</button>
          </div>
          <p className="note">替换前会核对选区未变化；若你在 Word 中改动过文字，请重新生成。</p>
        </section>
      )}
      </div>

      {message && <p className="notice ok">{message}</p>}
      {error && <p className="notice err">{error}</p>}
      {ready === false && <p className="note">正在等待 Word 就绪…</p>}
      </main>
    </div>
  );
}

function AskBox({ busy, onSubmit }: { busy: boolean; onSubmit: (question: string) => void }) {
  const [value, setValue] = useState('');
  const intent = detectIntent(value);
  const submit = () => {
    if (busy || !value.trim()) return;
    onSubmit(value.trim());
    setValue('');
  };
  return (
    <div className="ask-compose">
      <textarea
        className="instruction-input"
        value={value}
        placeholder="「这段证据是否充分？」提问 · 「改得更简洁」改写 · 「接着写下去」续写"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          // Ctrl/Cmd+Enter sends; plain Enter inserts a newline so a multi-part
          // question is not submitted halfway through.
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            submit();
          }
        }}
      />
      <div className="ask-compose-foot">
        {/* The intent is shown before sending, not after. Reading it from the
            instruction is a guess, and a guess the author cannot see is a guess
            they cannot correct — they would just get an unexpected rewrite. */}
        <span className="ask-intent" title="根据你输入的内容自动判断">
          {value.trim() ? `将执行：${INTENT_LABEL[intent]}` : 'Ctrl+Enter 发送'}
        </span>
        <button disabled={busy || !value.trim()} onClick={submit}>
          {intent === 'ask' ? '提问' : INTENT_LABEL[intent]}
        </button>
      </div>
    </div>
  );
}
