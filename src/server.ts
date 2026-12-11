import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Store } from './db.js';
import type { AppConfig } from './config.js';
import { tools, findTool } from './tools/registry.js';
import { buildStyleBrief } from './style-memory.js';

export function createServer(store: Store, config: AppConfig): Server {
  const server = new Server(
    { name: 'evidence-writer', version: '0.1.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: z.toJSONSchema(tool.schema) as Record<string, unknown>,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const tool = findTool(request.params.name);
    if (!tool) {
      return {
        content: [{ type: 'text', text: `Unknown tool: ${request.params.name}` }],
        isError: true,
      };
    }
    try {
      const rawArgs = (request.params.arguments ?? {}) as Record<string, unknown>;
      const args = tool.schema.parse(rawArgs);
      const docType = typeof rawArgs.docType === 'string' ? rawArgs.docType.trim() : '';
      const brief = docType ? buildStyleBrief(store.listStyleMemories(docType)) : null;
      const result = await tool.handler(args, {
        store, config,
        ...(brief && !brief.empty ? {
          styleBrief: {
            docType, text: brief.text,
            terms: brief.terms.map((t) => ({ from: t.from, to: t.to })),
            banned: brief.banned,
          },
        } : {}),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: 'text', text: `Tool error: ${message}` }],
        isError: true,
      };
    }
  });

  return server;
}

export async function startStdioServer(store: Store, config: AppConfig): Promise<void> {
  const server = createServer(store, config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
