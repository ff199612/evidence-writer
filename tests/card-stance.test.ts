// A verification result must present multiple viewpoints per claim: each
// evidence card carries its OWN stance and note, so a counter-example ("原文
// 只说…并未说…") is shown as a 不支持/部分印证 card rather than being dropped.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  validateCitations, cardStance, detectConflicts,
  type EvidencePointer, type ValidatedCitation,
} from '../src/evidence.js';

function pointer(id: number, text: string, opts: Partial<EvidencePointer> = {}): EvidencePointer {
  return {
    passageId: id, documentId: 1, path: `/data/doc-${id}.txt`,
    fileHash: `hash-${id}`, title: 'Doc', heading: '', page: 1,
    offsetStart: 0, offsetEnd: text.length, lineStart: 0, lineEnd: 0,
    text, sourceKind: 'local', ...opts,
  };
}

describe('per-card stance passthrough', () => {
  it('keeps stance and note on every accepted citation', () => {
    const claim = '中平六年董卓废汉少帝、立陈留王为帝';
    const pointers = [
      pointer(1, '中平六年，董卓率兵入洛阳，废少帝为弘农王，立陈留王为帝。'),
      pointer(2, '演义原文只说董卓已怀废立之意，没有写废立的结果。'),
    ];
    const result = validateCitations([
      { passageId: 1, quote: '中平六年，董卓率兵入洛阳，废少帝为弘农王，立陈留王为帝。', stance: 'support', note: '正史明载废立结果' },
      { passageId: 2, quote: '演义原文只说董卓已怀废立之意，没有写废立的结果。', stance: 'contradict', note: '演义仅言意图，未载结果' },
    ], pointers, claim, { keepLowRelevance: true });

    expect(result.accepted).toHaveLength(2);
    const stances = result.accepted.map((c) => c.stance);
    expect(stances).toContain('support');
    expect(stances).toContain('contradict');
    expect(result.accepted.find((c) => c.stance === 'contradict')?.stanceNote).toContain('未载结果');
  });

  it('drops an unknown stance instead of trusting it', () => {
    const claim = '中平六年董卓入洛阳';
    const ptr = pointer(3, '中平六年，董卓率兵入洛阳。');
    const result = validateCitations([
      { passageId: 3, quote: '中平六年，董卓率兵入洛阳。', stance: 'definitely_true' },
    ], [ptr], claim, { keepLowRelevance: true });
    expect(result.accepted).toHaveLength(1);
    expect(result.accepted[0].stance).toBeUndefined();
  });
});

describe('cardStance resolves card-level position', () => {
  const base = pointer(9, 'x');
  const cite = (over: Partial<ValidatedCitation> = {}): ValidatedCitation => ({
    passageId: 9, pointer: base, quote: 'x', quoteExact: true, ...over,
  });

  it('prefers the passage stance over the overall verdict', () => {
    expect(cardStance(cite({ stance: 'contradict' }), 'support')).toBe('contradict');
  });

  it('falls back to the overall verdict when no stance was given', () => {
    expect(cardStance(cite(), 'qualify')).toBe('qualify');
  });

  it('never lets a self-citation or OCR preview independently support', () => {
    const self = cite({ stance: 'support', pointer: pointer(9, 'x', { selfReference: true }) });
    const preview = cite({ stance: 'support', pointer: pointer(9, 'x', { previewOnly: true }) });
    expect(cardStance(self, 'support')).toBe('qualify');
    expect(cardStance(preview, 'support')).toBe('qualify');
    // A self-citation CAN still be shown as contradicting / qualifying.
    expect(cardStance(cite({ stance: 'contradict', pointer: pointer(9, 'x', { selfReference: true }) }), 'support')).toBe('contradict');
  });
});

describe('conflicting card stances surface for human review', () => {
  it('groups support and contradict cards under the same claim as high severity', () => {
    const groups = detectConflicts([
      { claim: '董卓废少帝', verdict: 'support' },
      { claim: '董卓废少帝', verdict: 'contradict' },
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].severity).toBe('high');
    expect(groups[0].verdicts.sort()).toEqual(['contradict', 'support']);
  });
});

describe('frontend keeps multiple viewpoints visible', () => {
  const panels = readFileSync(join(process.cwd(), 'web/src/panels.tsx'), 'utf8');
  const api = readFileSync(join(process.cwd(), 'web/src/api.ts'), 'utf8');
  const styles = readFileSync(join(process.cwd(), 'web/src/styles.css'), 'utf8');

  it('renders support and non-support labels in Chinese', () => {
    expect(panels).toMatch(/support: \{ label: '支持'/);
    expect(panels).toMatch(/contradict: \{ label: '不支持'/);
    expect(panels).toMatch(/qualify: \{ label: '部分印证'/);
    expect(panels).toMatch(/unclear: \{ label: '存疑'/);
  });

  it('shows each card its own stance note on the wire and in the DOM', () => {
    expect(api).toMatch(/stanceNote\?: string/);
    expect(panels).toMatch(/card\.stanceNote/);
    expect(panels).toMatch(/本条证据说明/);
    expect(styles).toMatch(/\.stance-note/);
  });
});
