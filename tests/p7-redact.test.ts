import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { buildDocx, redactText } from '../src/export.js';
import type { Draft } from '../src/db.js';

const draft = (content: string): Draft => ({
  id: 1, title: '脱敏测试稿', content, updated_at: '2026-12-07 00:00:00',
  source_path: '', source_hash: '',
});

describe('P7-6 local redaction', () => {
  it('redacts phone, ID, email, bank branch and name locally', () => {
    const value = redactText(
      '联系人：张三，电话 13812345678，证件 110101199001011234，邮箱 zhang@example.com，北京银行西城支行，王女士确认。'
    );
    expect(value).not.toContain('13812345678');
    expect(value).not.toContain('110101199001011234');
    expect(value).not.toContain('zhang@example.com');
    expect(value).not.toContain('北京银行西城支行');
    expect(value).not.toContain('王女士');
    expect(value).toContain('[手机号已脱敏]');
    expect(value).toContain('[机构已脱敏]');
    expect(value).toContain('[姓名已脱敏]');
  });

  it('keeps original text when redaction is not requested', async () => {
    const buffer = await buildDocx(
      draft('<p>联系人：张三，电话 13812345678。</p>'), [], { includeEvidence: false }
    );
    const xml = strFromU8(unzipSync(new Uint8Array(buffer))['word/document.xml']);
    expect(xml).toContain('13812345678');
  });

  it('exports a redacted DOCX while retaining rich text markup', async () => {
    const buffer = await buildDocx(
      draft('<p>联系人：张三，电话 <strong>13812345678</strong>。</p>'),
      [], { includeEvidence: false, redact: true }
    );
    const xml = strFromU8(unzipSync(new Uint8Array(buffer))['word/document.xml']);
    expect(xml).not.toContain('13812345678');
    expect(xml).not.toContain('张三');
    expect(xml).toContain('[手机号已脱敏]');
    expect(xml).toContain('<w:b');
  });
});
