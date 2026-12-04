import { loadConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { resolveSagDirectory, sagSearch } from '../src/sag.js';
import { findTool } from '../src/tools/registry.js';

const config = loadConfig();
const directory = await resolveSagDirectory(config);
console.log(`[sag-real] directory: ${directory || '(none)'}`);
if (!directory) process.exit(1);

const direct = await sagSearch(config, '商业银行合规风险管理', 3);
console.log(`[sag-real] adapter: ok=${direct.ok} hits=${direct.hits.length} warning=${direct.warning ?? '-'}`);
for (const hit of direct.hits.slice(0, 3)) {
  console.log(`  ${hit.path}:${hit.startLine}-${hit.endLine} | ${hit.content.slice(0, 80).replace(/\n/g, ' ')}`);
}
if (!direct.hits.length) process.exit(1);

const store = new Store(config);
const result = await findTool('search_evidence')!.handler(
  { query: '商业银行合规风险管理', source: 'sag', limit: 3 },
  { store, config }
) as { results: Array<Record<string, unknown>>; warning?: string };
console.log(`[sag-real] MCP search_evidence: results=${result.results.length} warning=${result.warning ?? '-'}`);
for (const row of result.results.slice(0, 3)) {
  console.log(`  passageId=${row.passageId} source=${row.source} path=${row.path} lines=${row.startLine}-${row.endLine}`);
  if (!row.passageId || row.source !== 'sag') process.exitCode = 1;
}
store.close();
console.log('[sag-real] PASS');
