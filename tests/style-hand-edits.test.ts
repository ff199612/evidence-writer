import { describe, it, expect } from 'vitest';
import { learnFromDiffs } from '../src/style-memory.js';
import type { DiffSegment } from '../src/snapshot-diff.js';

const seg = (op: DiffSegment['op'], text: string): DiffSegment => ({ op, text });

describe('hand edits to style rules', () => {
  it('turns a paired replacement into a term the author prefers', () => {
    const out = learnFromDiffs([
      { by: 'human', segments: [seg('equal', '我们'), seg('delete', '进行了研究'), seg('insert', '研究了')] },
    ]);
    const term = out.find((e) => e.category === 'term');
    expect(term).toBeDefined();
    expect(term!.surface).toBe('进行了研究');
    expect(term!.value).toBe('研究了');
    expect(term!.source).toBe('diff');
  });

  it('treats an unpaired deletion as a phrase the author refuses', () => {
    const out = learnFromDiffs([
      { by: 'human', segments: [seg('equal', '本行'), seg('delete', '积极赋能'), seg('equal', '各项工作')] },
    ]);
    const banned = out.find((e) => e.category === 'banned');
    expect(banned).toBeDefined();
    expect(banned!.surface).toBe('积极赋能');
  });

  /**
   * The safety boundary. AI hops are the model's own voice; feeding them back
   * would train the writer to imitate itself, which is the opposite of the goal.
   */
  it('ignores AI-originated changes entirely', () => {
    const out = learnFromDiffs([
      { by: 'ai', segments: [seg('delete', '进行了研究'), seg('insert', '深入研究了')] },
    ]);
    expect(out).toHaveLength(0);
  });

  it('declines to generalise from a whole-paragraph rewrite', () => {
    const longFrom = '甲'.repeat(60);
    const longTo = '乙'.repeat(60);
    const out = learnFromDiffs([{ by: 'human', segments: [seg('delete', longFrom), seg('insert', longTo)] }]);
    expect(out.filter((e) => e.category === 'term')).toHaveLength(0);
  });

  it('learns from human hops while a mixed timeline is present', () => {
    const out = learnFromDiffs([
      { by: 'ai', segments: [seg('delete', 'A措辞'), seg('insert', 'B措辞')] },
      { by: 'human', segments: [seg('delete', '进行了优化'), seg('insert', '优化了')] },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].surface).toBe('进行了优化');
    expect(out[0].value).toBe('优化了');
  });
});
