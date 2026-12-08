import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative: string) => readFileSync(join(root, relative), 'utf8');

/**
 * The UI once hard-coded the tier whitelist to ['project','general','web'] and
 * rendered MCP as an inert label. Typechecking alone did not catch it because
 * the frontend's EvidenceTier type also omitted 'mcp', so backend and frontend
 * disagreed while both compiled. These source contracts guard every link in
 * that chain: without all of them the verify request silently drops SAG.
 */
describe('frontend MCP tier is reachable', () => {
  const api = read('web/src/api.ts');
  const app = read('web/src/App.tsx');
  const settings = read('web/src/SettingsCenter.tsx');

  it('declares mcp in the frontend EvidenceTier type', () => {
    const match = api.match(/export type EvidenceTier = ([^;]+);/);
    expect(match).not.toBeNull();
    expect(match![1]).toContain("'mcp'");
  });

  it('keeps EvidenceTier and TierKey in sync', () => {
    const tier = api.match(/export type EvidenceTier = ([^;]+);/)![1];
    const key = api.match(/export type TierKey = ([^;]+);/)![1];
    const members = (value: string) => value.split('|').map((part) => part.trim()).filter(Boolean).sort();
    expect(members(tier)).toEqual(members(key));
  });

  it('includes mcp in the default active tiers', () => {
    const defaults = app.match(/const defaults: EvidenceTier\[\] = \[([^\]]+)\]/);
    expect(defaults).not.toBeNull();
    expect(defaults![1]).toContain("'mcp'");
  });

  it('allows mcp in the restored-tier whitelist', () => {
    const allowed = app.match(/const allowed = \[([^\]]+)\]/);
    expect(allowed).not.toBeNull();
    expect(allowed![1]).toContain("'mcp'");
  });

  it('renders mcp as a clickable tier chip in settings, not an inert label', () => {
    // The tier switch moved from the deleted recall sidebar into SettingsCenter's
    // "核查顺序" tab; it still drives verify/ask/write tiers.
    expect(settings).toMatch(/\(\[([^\]]*'mcp'[^\]]*)\] as EvidenceTier\[\]\)/);
    expect(settings).toContain('onClick={() => onToggleTier(tier)}');
    expect(settings).not.toContain('MCP 仅参考');
  });

  it('persists tier changes under the migrated localStorage key', () => {
    expect(app).toContain("localStorage.setItem('evidence-writer:tiers:v2'");
    expect(app).toContain("localStorage.getItem('evidence-writer:tiers:v2')");
  });
});
