// Evidence cards must cite the document (《三国演义》), never the software that
// indexed it ("SAG Wiki"). SAG reports its own name as the hit title; the real
// file name only survives in `path`. These tests pin the whole chain: raw
// MCP payload → normalized title → card source_heading → frontend label.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sourceDisplayName, type EvidencePointer } from '../src/evidence.js';
import { normalizeMcpPayload } from '../src/mcp/normalize.js';
import { headingForCitation } from '../src/tools/chunking.js';
import type { McpSource } from '../src/db.js';

const SAG: McpSource = {
  id: 2, name: 'SAG Wiki', transport: 'http', command: '', args: '[]',
  url: 'http://127.0.0.1:1/mcp', headers: '{}', tool_name: '', default_args: '{}',
  enabled: 1, description: '', created_at: '',
};

const SAG_PATH = 'C:\\Users\\me\\知识库目录\\《三国演义》【爱上阅读_www.isyd.net】.txt';

describe('sourceDisplayName', () => {
  it('derives the book name from a Windows path', () => {
    expect(sourceDisplayName(SAG_PATH)).toBe('《三国演义》【爱上阅读_www.isyd.net】');
  });

  it('returns empty for synthetic mcp:// paths so callers can fall back', () => {
    expect(sourceDisplayName('mcp://SAG Wiki')).toBe('');
    expect(sourceDisplayName('https://example.org/a')).toBe('');
    expect(sourceDisplayName('')).toBe('');
  });
});

describe('MCP title normalization', () => {
  it('replaces a tool-name title with the real file name', () => {
    const hits = normalizeMcpPayload({
      results: [{ title: 'SAG Wiki', text: '已怀废立之意', path: SAG_PATH }],
    }, SAG, 5);
    expect(hits[0].title).toBe('《三国演义》【爱上阅读_www.isyd.net】');
    expect(hits[0].title).not.toBe('SAG Wiki');
  });

  it('keeps a genuine document title when it is not the tool name', () => {
    const hits = normalizeMcpPayload({
      results: [{ title: '三国志·董卓传', text: '董卓入洛阳', path: SAG_PATH }],
    }, SAG, 5);
    expect(hits[0].title).toBe('三国志·董卓传');
  });

  it('falls back to the tool name only for synthetic paths', () => {
    const hits = normalizeMcpPayload({
      results: [{ text: '片段', path: 'mcp://SAG Wiki' }],
    }, SAG, 5);
    expect(hits[0].title).toBe('SAG Wiki');
  });
});

describe('card source heading', () => {
  const pointer = (over: Partial<EvidencePointer> = {}): EvidencePointer => ({
    passageId: 1, documentId: -1, path: SAG_PATH, fileHash: 'h',
    title: 'SAG Wiki', heading: '', page: 1, offsetStart: 0, offsetEnd: 5,
    lineStart: 55, lineEnd: 58, text: '片段', sourceKind: 'mcp', ...over,
  });

  it('uses the file name for MCP/SAG cards even when title is the software name', () => {
    expect(headingForCitation(pointer(), '已怀废立之意'))
      .toBe('《三国演义》【爱上阅读_www.isyd.net】');
    expect(headingForCitation(pointer({ sourceKind: 'sag' }), '已怀废立之意'))
      .toBe('《三国演义》【爱上阅读_www.isyd.net】');
  });

  it('leaves local passage headings untouched', () => {
    const local = pointer({ sourceKind: 'local', title: '报告', heading: '第三章' });
    expect(headingForCitation(local, '正文')).toBe('第三章');
  });
});

describe('frontend shows the document, not the software', () => {
  const panels = readFileSync(join(process.cwd(), 'web/src/panels.tsx'), 'utf8');

  it('prefers path file name for MCP/SAG cards in sourceLabel', () => {
    // sourceLabel must branch on mcp/sag BEFORE reading sourceHeading, so old
    // cards that already stored "SAG Wiki" are corrected on display too.
    const block = panels.slice(panels.indexOf('const sourceLabel'), panels.indexOf('const sourceLabel') + 900);
    expect(block).toMatch(/card\.sourceKind === 'mcp' \|\| card\.sourceKind === 'sag'/);
    expect(block.indexOf('card.sourceKind === \'mcp\'')).toBeLessThan(block.indexOf('card.sourceHeading'));
  });

  it('does not print the raw mcp:// tool path as a document name', () => {
    expect(panels).toMatch(/test\(base\)/);
    expect(panels).toContain('mcp:');
  });
});
