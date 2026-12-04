import { describe, expect, it } from 'vitest';
import {
  buildLiteralPatterns,
  cleanSagPath,
  collectSagHits,
  extractJson,
  literalTerms,
  normalizeSagHit,
  rankSagHits,
} from '../src/sag.js';

describe('SAG adapter parsing', () => {
  it('strips the Windows extended-length prefix', () => {
    expect(cleanSagPath('\\\\?\\C:\\Users\\me\\note.md')).toBe('C:\\Users\\me\\note.md');
    expect(cleanSagPath('/home/me/note.md')).toBe('/home/me/note.md');
  });

  it('extracts JSON from output with banner lines', () => {
    const parsed = extractJson('notice...\n{"results":[]}\ntrailing');
    expect(parsed).toEqual({ results: [] });
  });

  it('prefers absolute_path over the relative path and derives a heading', () => {
    const hit = normalizeSagHit({
      path: '..\\..\\知识库目录\\商业银行合规风险管理指引.md',
      absolute_path: '\\\\?\\C:\\Users\\me\\知识库目录\\商业银行合规风险管理指引.md',
      start_line: 12,
      end_line: 14,
      content: '# 商业银行合规风险管理指引\n第一条 目的',
    });
    expect(hit).not.toBeNull();
    expect(hit!.path).toBe('C:\\Users\\me\\知识库目录\\商业银行合规风险管理指引.md');
    expect(hit!.heading).toBe('商业银行合规风险管理指引');
    expect(hit!.startLine).toBe(12);
    expect(hit!.endLine).toBe(14);
    expect(hit!.content).toContain('第一条 目的');
  });

  it('collects results from the real SAG JSON shape', () => {
    const parsed = JSON.parse(JSON.stringify({
      protocol_version: 2,
      scope: '\\\\?\\C:\\kb',
      results: [
        {
          path: '..\\doc.md',
          absolute_path: '\\\\?\\C:\\kb\\doc.md',
          start_line: 3,
          end_line: 3,
          content: '合规风险需要持续监测',
        },
      ],
      files: [],
      matched: true,
      truncated: false,
    }));
    const hits = collectSagHits(parsed);
    expect(hits).toHaveLength(1);
    expect(hits[0].path).toBe('C:\\kb\\doc.md');
    expect(hits[0].content).toBe('合规风险需要持续监测');
  });

  it('ranks exact-phrase matches ahead of shorter n-gram matches', () => {
    expect(literalTerms('商业银行合规风险管理')[0]).toBe('商业银行合规风险管理');
    const weak = normalizeSagHit({
      absolute_path: 'C:\\kb\\annual.md', start_line: 3, content: '商业银行的年度报告',
    })!;
    const strong = normalizeSagHit({
      absolute_path: 'C:\\kb\\policy.md', start_line: 1, content: '# 商业银行合规风险管理指引',
    })!;
    expect(rankSagHits([weak, strong], '商业银行合规风险管理')[0].path).toBe('C:\\kb\\policy.md');
  });

  it('builds escaped local regex patterns for Chinese and ASCII queries', () => {
    const chinese = buildLiteralPatterns('商业银行合规风险管理');
    expect(chinese[0]).toBe('商业银行合规风险管理');
    expect(chinese).toContain('合规风险');
    expect(chinese.length).toBeLessThanOrEqual(30);

    const ascii = buildLiteralPatterns('risk (control)');
    expect(ascii).toContain('risk \\(control\\)');
  });
});
