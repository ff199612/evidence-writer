/**
 * Minimal OpenAI-compatible mock for local UI development.
 * Run: npx tsx scripts/mock-model-server.ts [port]
 * It echoes a real passageId and quote from the supplied evidence block so
 * server-side citation validation passes without any network model.
 */
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? 5199);

function firstMatch(content: string, pattern: RegExp): string {
  return content.match(pattern)?.[1] ?? '';
}

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += String(chunk); });
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.endsWith('/models')) {
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
      return;
    }
    let body: Record<string, any> = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
    const messages = (body.messages ?? []) as Array<{ role: string; content: string }>;
    const system = messages.find((message) => message.role === 'system')?.content ?? '';
    const user = messages.find((message) => message.role === 'user')?.content ?? '';
    const passageId = Number(firstMatch(user, /passageId:\s*(\d+)/) || 1);
    const quote = firstMatch(user, /text:\n([^\n]+)/).slice(0, 24);
    const isVerifier = system.includes('evidence verifier');
    const isCowriter = system.includes('inline co-writer');
    const content = JSON.stringify(
      isCowriter
        ? {
            text: '证据写作必须保留可回验的来源指针，任何论断都应能回溯到原文。',
            evidence: quote ? [{ passageId, quote }] : [],
            conditions: '仅依据当前项目知识库的本地片段',
            note: 'mock：按指令压缩并保留出处',
          }
        : isVerifier
          ? {
              verdict: 'support',
              reason: 'mock：原文支持该论断',
              confidence: 0.82,
              evidence: [{ passageId, quote }],
            }
          : {
              paragraphs: [{ text: '证据写作应当可回溯到原文。', evidence: [{ passageId, quote }] }],
            }
    );
    // OpenAI-compatible mock token accounting, so the local usage ledger is
    // non-zero and can be exercised without a paid model.
    const estimateTokens = (text: string): number => Math.max(1, Math.ceil(text.length / 2));
    const promptTokens = estimateTokens(`${system}\n${user}`);
    const completionTokens = estimateTokens(content);
    const payload = {
      model: 'mock-model',
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
      choices: [{
        message: {
          role: 'assistant',
          content,
        },
      }],
    };
    res.end(JSON.stringify(payload));
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`mock model ready: http://127.0.0.1:${port}/v1`);
});
