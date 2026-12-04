/**
 * Local OpenAI-compatible demo model for UI verification only.
 * Never used by the MCP server or production config; start it explicitly:
 *   MOCK_PORT=5190 npx tsx scripts/ui-demo-model.ts
 */
import { createServer } from 'node:http';

const port = Number(process.env.MOCK_PORT ?? 5190);
const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += String(chunk); });
  req.on('end', () => {
    let body: Record<string, any> = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* ignore */ }
    res.writeHead(200, { 'Content-Type': 'application/json' });

    if (req.url?.endsWith('/models')) {
      res.end(JSON.stringify({ data: [{ id: 'demo-model' }] }));
      return;
    }

    const messages = (body.messages ?? []) as Array<{ role: string; content: string }>;
    const system = messages.find((message) => message.role === 'system')?.content ?? '';
    const user = messages.find((message) => message.role === 'user')?.content ?? '';
    const passageId = Number(user.match(/passageId:\s*(\d+)/)?.[1] ?? -1);
    const quote = (user.match(/text:\n([^\n]+)/)?.[1] ?? '').trim().slice(0, 24);

    let payload: Record<string, unknown>;
    if (system.includes('evidence verifier')) {
      const claim = (user.match(/CLAIM:\n([^\n]+)/)?.[1] ?? '').trim();
      const verdict = claim.includes('矛盾') ? 'contradict'
        : claim.includes('限定') ? 'qualify'
          : 'support';
      payload = {
        verdict,
        reason: `演示判定：${verdict}`,
        confidence: 0.9,
        suggestion: verdict === 'support'
          ? '该论断可保留，建议补注可回验证据片段。'
          : `建议将「${claim.slice(0, 40)}」改写为限定表述，并注明证据范围。`,
        evidence: passageId > 0 && quote ? [{ passageId, quote }] : [],
      };
    } else {
      payload = {
        answer: '根据证据，该论断得到支持。',
        evidence: passageId > 0 && quote ? [{ passageId, quote }] : [],
      };
    }

    res.end(JSON.stringify({
      model: 'demo-model',
      choices: [{ message: { role: 'assistant', content: JSON.stringify(payload) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`evidence-writer demo model: http://127.0.0.1:${port}/v1`);
});
