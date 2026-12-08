import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { evidenceStrength } from '../src/evidence.js';

describe('evidenceStrength — objective, auditable card anchoring', () => {
  it('derives strong from high lexical relevance with no limiting signal', () => {
    const s = evidenceStrength({ relevance: 0.84 });
    expect(s.level).toBe('strong');
    expect(s.label).toBe('强');
    expect(s.reasons.join(' ')).toContain('84%');
  });

  it('grades mid and low relevance conservatively', () => {
    expect(evidenceStrength({ relevance: 0.45 }).level).toBe('moderate');
    expect(evidenceStrength({ relevance: 0.12 }).level).toBe('weak');
    expect(evidenceStrength({ relevance: 0 }).level).toBe('weak');
  });

  it('multi-source corroboration lifts a level but never beyond strong', () => {
    const lifted = evidenceStrength({ relevance: 0.2, sightings: 1 });
    expect(lifted.level).toBe('moderate');
    expect(lifted.reasons.join(' ')).toContain('2 个来源');
    const capped = evidenceStrength({ relevance: 0.95, sightings: 3 });
    expect(capped.level).toBe('strong');
  });

  it('caps weak relevance at weak even with corroboration', () => {
    const s = evidenceStrength({ relevance: 0.1, lowRelevance: true, sightings: 2 });
    expect(s.level).toBe('weak');
    expect(s.reasons.join(' ')).toContain('重叠弱');
  });

  it('a self-referenced card can never be anchored above weak', () => {
    const s = evidenceStrength({ relevance: 0.99, selfReference: true, sightings: 2 });
    expect(s.level).toBe('weak');
    expect(s.reasons.join(' ')).toContain('本稿自身');
  });

  it('external MCP/web/snippets cap at moderate — no local page to verify', () => {
    for (const kind of ['mcp', 'sag', 'web', 'MCP']) {
      const s = evidenceStrength({ relevance: 0.99, sourceKind: kind });
      expect(s.level, kind).toBe('moderate');
      expect(s.reasons.join(' ')).toContain('外部索引');
    }
  });

  it('a stale or invalid citation source is always invalid', () => {
    expect(evidenceStrength({ stale: true, relevance: 0.99 }).level).toBe('invalid');
    expect(evidenceStrength({ citationInvalid: true, relevance: 0.99 }).level).toBe('invalid');
  });

  it('NEVER reads the model confidence — the 90%-with-no-evidence case', () => {
    // The model used to emit confidence 0.9 for a passage that only said
    // "钟会出师" while the claim was about 魏元帝拜征西大将军.
    const s = evidenceStrength({ relevance: 0.12, lowRelevance: true, sourceKind: 'mcp' });
    expect(s.level).toBe('weak');
    expect(JSON.stringify(s)).not.toContain('0.9');
    expect(Object.keys(s).sort()).toEqual(['label', 'level', 'reasons']);
  });

  it('every rating carries auditable reasons', () => {
    const cases = [
      {}, { relevance: 0.5 }, { stale: true }, { selfReference: true },
      { sourceKind: 'mcp', relevance: 0.8 }, { citationInvalid: true },
    ];
    for (const input of cases) {
      const s = evidenceStrength(input);
      expect(s.reasons.length, JSON.stringify(input)).toBeGreaterThan(0);
      expect(s.label).toBeTruthy();
    }
  });

  it('UI shows neither a confidence percentage nor a top-bar strength badge', () => {
    const panels = readFileSync(new URL('../web/src/panels.tsx', import.meta.url), 'utf8');
    expect(panels).not.toMatch(/Math\.round\(card\.confidence \* 100\)/);
    expect(panels).not.toContain('strength-badge');
    expect(panels).not.toContain('strengthMeta');
    // The auditable basis remains available inside the expanded card.
    expect(panels).toContain('strength-reasons');
  });

  it('wire shape renames raw model score to confidenceModel', () => {
    const api = readFileSync(new URL('../src/web/api.ts', import.meta.url), 'utf8');
    expect(api).toContain('confidenceModel: card.confidence');
    expect(api).toMatch(/strength:\s*evidenceStrength\(/);
  });
});
