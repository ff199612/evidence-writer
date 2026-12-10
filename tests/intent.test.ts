// One entry point, three outcomes.
//
// 改写 and 续写 used to be their own chips, which made the author choose a mode
// before saying what they wanted. The intent is now read from the instruction, so
// this vocabulary is the whole contract — if 改得更简洁 sends a question, the
// author loses the rewrite and has no idea why.

import { describe, expect, it } from 'vitest';
import { detectIntent } from '../word-addin/src/App.js';

describe('intent detection', () => {
  it('reads a plain question as a question', () => {
    expect(detectIntent('这段关于合规风险的表述，证据是否充分？')).toBe('ask');
    expect(detectIntent('为什么要这样表述')).toBe('ask');
    expect(detectIntent('如何理解这个条款？')).toBe('ask');
    expect(detectIntent('有哪些风险点')).toBe('ask');
  });

  it('reads a rewrite instruction as a rewrite', () => {
    expect(detectIntent('改得更简洁')).toBe('polish');
    expect(detectIntent('润色一下')).toBe('polish');
    expect(detectIntent('改成公文语体')).toBe('polish');
    expect(detectIntent('压缩到 100 字以内')).toBe('polish');
    expect(detectIntent('这段太啰嗦，精简')).toBe('polish');
  });

  it('reads a continuation request as a continuation', () => {
    expect(detectIntent('接着写')).toBe('continue');
    expect(detectIntent('续写一段')).toBe('continue');
    expect(detectIntent('往下写，讲下一步措施')).toBe('continue');
    expect(detectIntent('再写一段关于风险防控的')).toBe('continue');
  });

  it('prefers a question over a keyword inside it', () => {
    // "为什么要这样改写" asks WHY. Sending it to the rewrite endpoint would
    // silently replace the author's paragraph with new prose.
    expect(detectIntent('为什么要这样改写？')).toBe('ask');
  });

  it('falls back to a question when nothing matches', () => {
    expect(detectIntent('这段和上一段的说法不一致')).toBe('ask');
    expect(detectIntent('')).toBe('ask');
  });

  it('separates 扩写 from 续写 by which list claims it first', () => {
    // 扩写 contains 写, so the continue list must not swallow it: expanding the
    // existing text is a rewrite. This pins the precedence between the two lists.
    expect(detectIntent('扩写这段')).toBe('polish');
    expect(detectIntent('展开说明')).toBe('polish');
  });
});
