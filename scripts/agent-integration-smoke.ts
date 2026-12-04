import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import { startMockModel, completion, userContent, firstPassageId, firstQuote } from '../tests/mock-model.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

interface StdioTarget {
  label: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`AGENT SMOKE FAIL: ${message}`);
}

function textOf(result: CallToolResult): string {
  assert(!result.isError, `tool returned error: ${JSON.stringify(result).slice(0, 400)}`);
  const block = result.content.find((item) => item.type === 'text');
  assert(block && 'text' in block, 'tool result has no text block');
  return block.text;
}

function jsonOf<T>(result: CallToolResult): T {
  return JSON.parse(textOf(result)) as T;
}

function loadTargets(): StdioTarget[] {
  const workbuddyPath = join(homedir(), '.workbuddy', 'mcp.json');
  const workbuddy = JSON.parse(readFileSync(workbuddyPath, 'utf8')) as {
    mcpServers?: Record<string, {
      command?: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
    }>;
  };
  const wb = workbuddy.mcpServers?.['evidence-writer'];
  assert(wb?.command && wb.args?.length && wb.cwd, `${workbuddyPath}: evidence-writer entry missing`);

  const harnessPath = join(homedir(), '.sla', 'dsh', 'profiles', 'web', 'cordis.patch.yml');
  const patch = yaml.load(readFileSync(harnessPath, 'utf8')) as Array<{
    id?: string;
    name?: string;
    config?: {
      transport?: string;
      command?: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
    };
  }>;
  const h = patch.find((entry) => entry.id === 'mcp-evidence-writer');
  assert(h?.name === '@deepseek-ai/dsh-mcp-client', `${harnessPath}: mcp-evidence-writer entry missing`);
  assert(h.config?.transport === 'stdio' && h.config.command && h.config.args?.length,
    `${harnessPath}: stdio config incomplete`);

  return [
    {
      label: 'WorkBuddy',
      command: wb.command,
      args: wb.args,
      cwd: wb.cwd,
      env: { ...(wb.env ?? {}) },
    },
    {
      label: 'DeepSeek Harness',
      command: h.config.command,
      args: h.config.args,
      cwd: h.config.cwd ?? wb.cwd,
      env: { ...(h.config.env ?? {}) },
    },
  ];
}

const dataDir = mkdtempSync(join(tmpdir(), 'ew-agent-smoke-'));
const mockModel = await startMockModel((req) => {
  const content = userContent(req);
  const passageId = firstPassageId(content);
  const quote = firstQuote(content);
  const messages = req.body.messages as Array<{ role: string; content: string }>;
  const system = messages.find((m) => m.role === 'system')?.content ?? '';
  if (system.includes('evidence verifier')) {
    return completion(JSON.stringify({
      verdict: 'support',
      reason: 'Agent 联调 smoke：原文支持该论断。',
      confidence: 0.88,
      evidence: [{ passageId, quote }],
    }));
  }
  return completion(JSON.stringify({
    paragraphs: [{ text: '证据写作应当可回溯到原文。', evidence: [{ passageId, quote }] }],
    notes: 'agent integration smoke',
  }));
});

async function runTarget(target: StdioTarget): Promise<void> {
  const env = {
    ...process.env,
    ...target.env,
    OPENAI_BASE_URL: mockModel.baseUrl,
    OPENAI_API_KEY: 'sk-agent-smoke',
    OPENAI_MODEL: 'mock-model',
    EVIDENCE_WRITER_DATA: dataDir,
  } as Record<string, string>;

  const transport = new StdioClientTransport({
    command: target.command,
    args: target.args,
    cwd: target.cwd,
    env,
    stderr: 'pipe',
  });
  const client = new Client(
    { name: `agent-smoke-${target.label}`, version: '1.0.0' },
    { capabilities: {} },
  );

  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    for (const required of [
      'create_library', 'list_libraries', 'import_text', 'import_pdf',
      'search_evidence', 'search_tiered', 'read_passage', 'verify_claim', 'draft_with_evidence',
      'verify_document', 'detect_conflicts', 'check_citations',
      'suggest_evidence', 'ask_with_context', 'polish_with_evidence',
      'autocomplete', 'continue_writing', 'parse_references', 'get_usage',
      'resolve_conflict', 'reopen_conflict',
    ]) {
      assert(names.includes(required), `${target.label}: ${required} missing`);
    }

    const libraries = jsonOf<{ sag: { available: boolean } }>(
      await client.callTool({ name: 'list_libraries', arguments: {} }),
    );
    assert(libraries.sag.available, `${target.label}: SAG unavailable`);

    const search = jsonOf<{
      results: Array<{ source: string; passageId?: number; path?: string; lineStart?: number; text?: string }>;
    }>(await client.callTool({
      name: 'search_evidence',
      arguments: { query: '商业银行合规风险管理指引', limit: 5, source: 'sag' },
    }));
    const sagHit = search.results.find(
      (hit) => hit.source === 'sag' && typeof hit.passageId === 'number' && hit.passageId >= 1_000_000_000,
    );
    assert(sagHit, `${target.label}: no SAG passageId returned`);
    assert(sagHit.lineStart && sagHit.path, `${target.label}: SAG hit missing path/line number`);

    const tiered = jsonOf<{ tiers: Record<string, unknown[]>; counts: Record<string, number> }>(
      await client.callTool({
        name: 'search_tiered',
        arguments: { query: '商业银行合规风险管理指引', limit: 3, includeSag: false },
      }),
    );
    assert(tiered.tiers.project && tiered.tiers.general && tiered.tiers.mcp,
      `${target.label}: search_tiered missing tier groups`);

    const claim = jsonOf<{
      verdict: string;
      evidenceCards: Array<{ sourceKind: string; quoteExact: boolean; path: string; lineStart: number }>;
    }>(await client.callTool({
      name: 'verify_claim',
      arguments: {
        claim: '商业银行应当建立健全合规风险管理框架。',
        passageIds: [sagHit.passageId as number],
      },
    }));
    assert(claim.verdict === 'support', `${target.label}: verify_claim verdict=${claim.verdict}`);
    assert(claim.evidenceCards.length > 0, `${target.label}: verify_claim produced no cards`);
    assert(claim.evidenceCards[0].sourceKind === 'sag', `${target.label}: card is not SAG-sourced`);
    assert(claim.evidenceCards[0].quoteExact, `${target.label}: card quote not exact`);

    const draft = jsonOf<{
      draftId: number;
      content: string;
      cards: Array<{ sourceKind: string }>;
    }>(await client.callTool({
      name: 'draft_with_evidence',
      arguments: {
        topic: '商业银行合规风险管理',
        instruction: '简洁，100字',
        passageIds: [sagHit.passageId as number],
      },
    }));
    assert(draft.draftId > 0 && draft.content.includes('[E'), `${target.label}: draft missing citation marker`);
    assert(draft.cards.some((card) => card.sourceKind === 'sag'), `${target.label}: draft has no SAG card`);

    const document = jsonOf<{ total: number }>(await client.callTool({
      name: 'verify_document',
      arguments: {
        text: '商业银行应当建立健全合规风险管理框架。',
        passageIds: [sagHit.passageId as number],
        draftId: draft.draftId,
      },
    }));
    assert(document.total === 1, `${target.label}: verify_document total=${document.total}`);

    console.log(`[${target.label}] PASS: tools=${names.length}, SAG passageId=${sagHit.passageId}, line=${sagHit.lineStart}`);
    console.log(`[${target.label}] verify_claim=${claim.verdict}, cards=${claim.evidenceCards.length}, draftId=${draft.draftId}`);
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const targets = loadTargets();
  console.log('[agent-smoke] targets:', targets.map((target) => target.label).join(' + '));
  for (const target of targets) {
    await runTarget(target);
  }
  console.log('[agent-smoke] PASS');
}

main()
  .catch(async (error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mockModel.close().catch(() => undefined);
  });
