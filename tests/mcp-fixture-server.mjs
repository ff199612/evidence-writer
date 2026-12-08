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

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== 'search') throw new Error(`unknown tool ${request.params.name}`);
  const query = String(request.params.arguments?.query ?? '');
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        results: [{
          title: '外部制度库',
          text: `外部知识库命中：${query} 的可回验证据原则。`,
          path: 'sag://policy/001',
          heading: '第45回',
          start_line: 1230,
          end_line: 1260,
          score: 0.92,
        }],
      }),
    }],
  };
});

await server.connect(new StdioServerTransport());
