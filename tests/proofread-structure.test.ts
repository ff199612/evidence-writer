// Structural advice must never become a writable edit.
//
// An issue carries a verbatim span plus a replacement, so applying it is a
// string substitution. A structure suggestion carries an instruction ("move
// this paragraph after §3") — there is no span to replace. These tests pin the
// two guards that keep the read-only card honest: the anchor must exist in the
// manuscript, and the optional-cut kinds must survive normalisation so the
// client can put them in their own folded column.

import { describe, expect, it } from 'vitest';
import {
  normalizeIssues, normalizeStructures, PROOFREAD_KIND_LABEL, STRUCTURE_KIND_LABEL,
} from '../src/tools/defs/proofread.js';
import { PROOFREAD_KINDS } from '../src/tools/schema.js';

const DOC = '第一章 总则\n本制度适用于全体员工。\n\n第二章 职责\n各部门应当履行职责。\n\n第三章 附则\n本制度自发布之日起施行。';

describe('structural suggestions stay locatable and bounded', () => {
  it('keeps a suggestion whose anchor is copied verbatim', () => {
    const paragraphText = '第三章 附则\n本制度自发布之日起施行。';
    const at = DOC.indexOf(paragraphText);
    const out = normalizeStructures({
      structures: [{ kind: 'move', anchor: '第三章 附则', suggestion: '把本章移到第二章之前', reason: '逻辑顺序', severity: 'high' }],
    }, paragraphText, 5, at);

    expect(out).toHaveLength(1);
    expect(out[0].kind).toBe('move');
    expect(out[0].offset).toBe(at);
    expect(out[0].paragraph).toBe(5);
  });

  it('drops an anchor that is not in the paragraph', () => {
    const out = normalizeStructures({
      structures: [{ kind: 'cut', anchor: '不存在的文字', suggestion: '删除本段' }],
    }, DOC, 1);
    expect(out).toHaveLength(0);
  });

  it('drops an unknown kind and an empty instruction', () => {
    const out = normalizeStructures({
      structures: [
        { kind: 'rewrite', anchor: '第一章 总则', suggestion: '改写一下' },
        { kind: 'cut', anchor: '第一章 总则', suggestion: '' },
      ],
    }, DOC, 1);
    expect(out).toHaveLength(0);
  });

  it('dedupes repeated anchors and caps the total at three', () => {
    const out = normalizeStructures({
      structures: [
        { kind: 'cut', anchor: '第一章 总则', suggestion: '删' },
        { kind: 'cut', anchor: '第一章 总则', suggestion: '再删一次' },
        { kind: 'move', anchor: '第二章 职责', suggestion: '移' },
        { kind: 'split', anchor: '第三章 附则', suggestion: '拆' },
        { kind: 'reorder', anchor: '本制度适用于全体员工。', suggestion: '调' },
      ],
    }, DOC, 1);
    expect(out).toHaveLength(3);
    expect(new Set(out.map((item) => item.anchor)).size).toBe(3);
  });

  it('never emits a replacement field that could be applied', () => {
    const out = normalizeStructures({
      structures: [{ kind: 'merge', anchor: '第二章 职责', suggestion: '与下段合并', original: '第二章 职责', replacement: '合并后的段落' }],
    }, DOC, 3);
    expect(out[0]).not.toHaveProperty('original');
    expect(out[0]).not.toHaveProperty('replacement');
  });

  it('exposes labels for every kind the server accepts', () => {
    for (const kind of Object.keys(STRUCTURE_KIND_LABEL)) expect(kind).toBeTruthy();
  });
});

describe('optional cuts are first-class proofread issues', () => {
  it('normalises filler and redundancy with anchored replacements', () => {
    const text = '在当前的形势之下，本项工作具有重要意义。本项工作具有重要意义。';
    const { issues, dropped } = normalizeIssues({
      issues: [
        { kind: 'filler', severity: 'low', original: '在当前的形势之下，本项工作', suggestion: '本项工作', reason: '空转铺垫' },
        { kind: 'redundancy', severity: 'low', original: '本项工作具有重要意义。本项工作具有重要意义。', suggestion: '本项工作具有重要意义。', reason: '同义反复' },
      ],
    }, text);
    expect(dropped).toBe(0);
    expect(issues.map((i) => i.kind)).toEqual(['filler', 'redundancy']);
    expect(issues.every((i) => i.offset >= 0)).toBe(true);
  });

  it('registers optional cuts in the schema and label map', () => {
    expect(PROOFREAD_KINDS).toContain('filler');
    expect(PROOFREAD_KINDS).toContain('redundancy');
    expect(PROOFREAD_KIND_LABEL.filler).toBe('套话空转');
    expect(PROOFREAD_KIND_LABEL.redundancy).toBe('冗余重复');
  });
});
