import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const server = new Server(
  { name: 'evidence-writer-fixture', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{
    name: 'search',
    description: 'Fixture search tool',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number' } },
    },
  }],
}));

// `--fixed` returns a constant two-passage corpus instead of echoing the query,
// so a baseline test can assert on real matching rather than on an echo loop.
// `--literal-only` simulates a keyword engine that only answers long phrases,
// which is how the fallback ladder gets exercised.
const FIXED = process.argv.includes('--fixed') || process.argv.includes('--literal-only');
const LITERAL_ONLY = process.argv.includes('--literal-only');

const FIXED_RESULTS = [
  {
    title: '三国演义',
    text: '昭遂拜钟会为镇西将军，假节钺，都督关中人马，调遣青徐兖豫荆扬等处；'
      + '一面差人持节令邓艾为征西将军，都督关外陇上，使约期伐蜀。',
    path: 'sag://novel/116',
    heading: '第116回',
    start_line: 1230,
    end_line: 1260,
    score: 0.93,
  },
  {
    title: '年度重点任务说明',
    text: '关于年度重点任务分工的说明：各单位应按季度报送进展，年末统一考核。',
    path: 'sag://policy/002',
    heading: '二、任务分工',
    start_line: 40,
    end_line: 88,
    score: 0.41,
  },
];

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== 'search') throw new Error(`unknown tool ${request.params.name}`);
  const query = String(request.params.arguments?.query ?? '');
  // A keyword engine that only answers phrases long enough to be unique.
  if (LITERAL_ONLY && query.length < 20) {
    return { content: [{ type: 'text', text: JSON.stringify({ results: [] }) }] };
  }
  const results = FIXED
    ? FIXED_RESULTS
    : [{
      title: '外部制度库',
      text: `外部知识库命中：${query} 的可回验证据原则。`,
      path: 'sag://policy/001',
      heading: '第45回',
      start_line: 1230,
      end_line: 1260,
      score: 0.92,
    }];
  return {
    content: [{ type: 'text', text: JSON.stringify({ results }) }],
  };
});

await server.connect(new StdioServerTransport());
