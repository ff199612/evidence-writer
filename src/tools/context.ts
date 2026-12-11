// Tool contract shared by every tool definition (ToolContext, ToolDefinition)
// plus the small JSON/row helpers the handlers reuse.

import { z } from 'zod';
import type { Store } from '../db.js';
import { defaultWebSearchConfig, type WebSearchConfig } from '../web-search.js';
import type { AppConfig } from '../config.js';

/** Tests and older callers may construct AppConfig without the optional web tier. */
export function webConfig(ctx: ToolContext): WebSearchConfig {
  return ctx.config.web ?? defaultWebSearchConfig();
}

export function parseJsonArray(raw: string): string[] {
  try { const value = JSON.parse(raw || '[]') as unknown; return Array.isArray(value) ? value.map(String) : []; }
  catch { return []; }
}

export function parseJsonObject(raw: string): Record<string, string> {
  try { const value = JSON.parse(raw || '{}') as unknown; return value && typeof value === 'object' ? value as Record<string, string> : {}; }
  catch { return {}; }
}

export function localHit(
  row: { library_scope: string; library_id: number; library_name: string; library_derived?: number },
  source: 'local',
) {
  const derived = Boolean(row.library_derived);
  return {
    ...row,
    source,
    tier: derived ? 'derived' : row.library_scope === 'project' ? 'project' : 'general',
    derived,
    independent: !derived,
    tierLabel: derived ? '派生／不可独立佐证' : undefined,
  };
}

export interface ToolContext {
  store: Store;
  config: AppConfig;
  /**
   * Author's style brief for the selected document type. Optional and ADVISORY:
   * handlers render it as "the author tends to…", never as a hard rewrite rule.
   * Built once per call from style_memories; absent when no type is selected.
   */
  styleBrief?: {
    docType: string;
    text: string;
    terms: Array<{ from: string; to: string }>;
    banned: string[];
  };
}

export interface ToolDefinition {
  name: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}
