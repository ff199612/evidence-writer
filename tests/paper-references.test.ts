import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  validateParagraphs, renderDraft, numberedCitations, type EvidencePointer,
} from '../src/evidence.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function pointer(id: number, text: string, page = 1): EvidencePointer {
  return {
    passageId: id, documentId: 0, path: `/data/doc-${id}.pdf`, fileHash: 'h',
    offsetStart: 100, offsetEnd: 100 + text.length, page, lineStart: 0, lineEnd: 0,
    text, sourceKind: 'local', heading: '', title: '', fetchedAt: '', selfReference: false,
  };
}

describe('paper-style references in generated drafts', () => {
  it('uses global [n] markers and a 参考文献 list, not the old EP labels', () => {
    const validated = validateParagraphs([
      { text: '先提出方法。', evidence: [{ passageId: 3, quote: 'indexes passages' }] },
      { text: '再给出结论。', evidence: [{ passageId: 8, quote: 'jumping back' }] },
    ], [pointer(3, 'The method indexes passages.', 2), pointer(8, 'Offsets allow jumping back.', 4)]);

    const rendered = renderDraft(validated.paragraphs);
    expect(rendered).toContain('[1]');
    expect(rendered).toContain('[2]');
    expect(rendered).not.toContain('[EP');
    expect(rendered).not.toContain('Evidence Cards');
    expect(rendered).toContain('\n参考文献\n');
  });

  it('keeps in-text markers, reference list and markerMap on the same numbers', () => {
    const pointers = [pointer(3, 'The method indexes passages.', 2), pointer(8, 'Offsets allow jumping back.', 4)];
    const validated = validateParagraphs([
      { text: '第一段。', evidence: [{ passageId: 3, quote: 'indexes passages' }, { passageId: 8, quote: 'jumping back' }] },
    ], pointers);
    const refs = numberedCitations(validated.paragraphs);
    expect(refs.map((r) => r.marker)).toEqual(['[1]', '[2]']);
    expect(refs[0].citation.pointer.passageId).toBe(3);
    expect(refs[1].citation.pointer.passageId).toBe(8);

    const rendered = renderDraft(validated.paragraphs);
    // The body marker and the reference entry share the same number.
    expect(rendered).toContain('第一段。[1][2]');
    expect(rendered).toContain('[1] doc-3');
    expect(rendered).toContain('[2] doc-8');
  });

  it('the frontend still turns [n] markers into clickable evidence refs', () => {
    const app = readFileSync(join(root, 'web/src/App.tsx'), 'utf8');
    expect(app).toContain('data-evidence-ref');
    expect(app).toContain('data-passage-id');
    // plainToHtml still consumes markerMap from the backend.
    expect(app).toContain('plainToHtml(result.content, result.markerMap');
  });
});
