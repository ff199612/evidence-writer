import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCardSuggestion, sanitizeSuggestion } from '../src/evidence.js';
import { Store } from '../src/db.js';
import type { AppConfig } from '../src/config.js';
import { escapeHtmlText, locateTextRange } from '../web/src/text-range.js';

describe('evidence card revision suggestions', () => {
  it('sanitises model output: no citation markers, URLs or markdown fences', () => {
    const cleaned = sanitizeSuggestion(
      '```json\n建议：论断应限定在现有证据范围内 [E1.1]，详见 https://example.com/x\n```',
      '原论断',
    );
    expect(cleaned).toContain('论断应限定在现有证据范围内');
    expect(cleaned).not.toContain('[E1.1]');
    expect(cleaned).not.toContain('https://');
    expect(cleaned).not.toContain('```');
    expect(sanitizeSuggestion('原论断', '原论断')).toBe('');
  });

  it('prefers a model suggestion and records the source', () => {
    const result = buildCardSuggestion({
      claim: '全部情形均成立 [E1.1]',
      verdict: 'qualify',
      quote: '仅在样本范围内成立',
      modelSuggestion: '该结论仅在样本范围内成立，需限定适用条件。',
    });
    expect(result.source).toBe('model');
    expect(result.text).toContain('仅在样本范围内成立');
    expect(result.target).toBe('全部情形均成立');
  });

  it('falls back to a deterministic rule suggestion for drafting helpers', () => {
    const result = buildCardSuggestion({
      claim: '该政策显著提升效率',
      verdict: 'contradict',
      quote: '证据显示提升并不显著',
    });
    expect(result.source).toBe('rule');
    expect(result.text).toContain('不一致');
    expect(result.text.length).toBeLessThanOrEqual(180);
  });

  it('emits no suggestion for a card when the model had no context-aware rewrite', () => {
    // A generic "建议收窄表述范围" is not a useful answer to "how should THIS
    // sentence read in THIS manuscript" — absence is better than a boilerplate.
    const result = buildCardSuggestion({
      claim: '中平六年，董卓废汉少帝，立陈留王为帝。',
      verdict: 'qualify',
      quote: '已怀废立之意',
      modelSuggestion: '',
      allowRuleFallback: false,
    });
    expect(result.text).toBe('');
    expect(result.source).toBe('');
    expect(result.target).toBe('中平六年，董卓废汉少帝，立陈留王为帝。');
  });

  it('still uses a model rewrite when one is supplied for a card', () => {
    const result = buildCardSuggestion({
      claim: '中平六年，董卓废汉少帝，立陈留王为帝。',
      verdict: 'qualify',
      modelSuggestion: '演义仅载董卓怀废立之意，未言废立已成，宜改为「阴有废立之谋」。',
      allowRuleFallback: false,
    });
    expect(result.source).toBe('model');
    expect(result.text).toContain('阴有废立之谋');
  });
});

describe('one-click adopt text range', () => {
  const host = (text: string) => ({
    state: { doc: { descendants: (cb: (node: { isTextblock: boolean; textContent: string }, pos: number) => boolean | void) => {
      cb({ isTextblock: true, textContent: text }, 0);
    } } },
  });

  it('matches an exact claim and stops before trailing citation markers', () => {
    const range = locateTextRange(host('证据锚定是核心要求[E1.1]'), '证据锚定是核心要求');
    expect(range).toEqual({ from: 1, to: 1 + '证据锚定是核心要求'.length });
  });

  it('matches with whitespace differences', () => {
    const range = locateTextRange(host('证据 锚定 是核心要求'), '证据锚定是核心要求');
    expect(range).toEqual({ from: 1, to: 1 + '证据 锚定 是核心要求'.length });
  });

  it('returns null when the manuscript no longer contains the target', () => {
    expect(locateTextRange(host('已改写的正文'), '原始论断')).toBeNull();
  });

  it('refuses ambiguous duplicates instead of replacing the wrong occurrence', () => {
    expect(locateTextRange(host('同一论断。同一论断。'), '同一论断')).toBeNull();
  });

  it('escapes HTML before insertion', () => {
    expect(escapeHtmlText('<script>alert("x")</script>')).toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  });
});

describe('suggestion status persistence', () => {
  let dir: string;
  let store: Store;
  let config: AppConfig;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ew-suggestion-'));
    config = {
      dataDir: dir,
      dbPath: join(dir, 'test.sqlite'),
      sag: { cliPath: 'none', directory: '', mode: 'auto', timeoutMs: 1000 },
      pdf: { pythonPath: 'python', timeoutMs: 30000 },
      model: { baseUrl: '', apiKey: '', model: '', timeoutMs: 5000, maxRetries: 0 },
    };
    store = new Store(config);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('stores a card suggestion and tracks adopt / ignore / restore', () => {
    const card = store.addEvidenceCard({
      draft_id: null,
      claim: '待改写论断',
      verdict: 'contradict',
      source_document_id: null,
      source_path: '/tmp/source.pdf',
      source_file_hash: 'hash',
      offset_start: 0,
      offset_end: 10,
      page: 1,
      quote: '原文片段',
      confidence: 0.8,
      source_kind: 'local',
      suggestion: '建议改写',
      suggestion_source: 'model',
      suggestion_target: '待改写论断',
    });
    expect(card.suggestion).toBe('建议改写');
    expect(card.suggestion_status).toBe('pending');

    expect(store.setSuggestionStatus(card.id, 'accepted')?.suggestion_status).toBe('accepted');
    expect(store.setSuggestionStatus(card.id, 'dismissed')?.suggestion_status).toBe('dismissed');
    expect(store.setSuggestionStatus(card.id, 'pending')?.suggestion_status).toBe('pending');
    expect(store.getEvidenceCard(card.id)?.suggestion_target).toBe('待改写论断');
  });
});
