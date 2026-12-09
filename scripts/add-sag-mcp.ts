// One-off: register the local SAG knowledge base as an MCP source.
//
//   node node_modules/tsx/dist/cli.mjs scripts/add-sag-mcp.ts
//
// Written as a script rather than an API call because the HTTP test endpoint
// spawns the child process inline; configuring from a separate process keeps a
// misbehaving source from disturbing the running service.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';
import { loadConfig } from '../src/config.js';

const SAG_CLI = join(homedir(), '.local', 'bin', 'sag.exe');
const KNOWLEDGE_DIR = join(homedir(), 'OneDrive', 'AI大赛', '知识库目录');

if (!existsSync(SAG_CLI)) {
  console.error(`找不到 SAG 可执行文件：${SAG_CLI}`);
  process.exit(1);
}

const config = loadConfig();
const store = new Store(config);

const NAME = 'SAG 本地知识库';
const existing = store.listMcpSources().find((item) => item.name === NAME);

// `args` is stored as a JSON array string — that is what StdioClientTransport
// parses. Passing a space-separated string here leaves args empty and the child
// starts with no subcommand, which is how a source ends up looking "configured
// but dead".
const payload = {
  name: NAME,
  transport: 'stdio' as const,
  command: SAG_CLI,
  args: JSON.stringify(['mcp', '--stdio']),
  url: '',
  headers: '{}',
  tool_name: 'search',
  default_args: JSON.stringify({ mode: 'fast' }),
  capabilities: '{}',
  paths: JSON.stringify(existsSync(KNOWLEDGE_DIR) ? [KNOWLEDGE_DIR] : []),
  weight: 1,
  max_queries: 3,
  min_coverage: 0.15,
  enabled: 1,
  description: '本地 SAG Wiki 知识库（字面检索，不调用模型）',
};

if (existing) {
  store.db.prepare(`
    UPDATE mcp_sources SET transport=?, command=?, args=?, tool_name=?, default_args=?,
      paths=?, min_coverage=?, enabled=?, description=? WHERE id=?
  `).run(
    payload.transport, payload.command, payload.args, payload.tool_name,
    payload.default_args, payload.paths, payload.min_coverage, payload.enabled,
    payload.description, existing.id,
  );
  console.log(`已更新 MCP 源 #${existing.id}：${NAME}`);
} else {
  const created = store.addMcpSource(payload);
  console.log(`已创建 MCP 源 #${created.id}：${NAME}`);
}

for (const source of store.listMcpSources()) {
  console.log(` - #${source.id} ${source.name} | enabled=${source.enabled} | ${source.transport} | ${source.command} ${source.args}`);
}
store.close();
