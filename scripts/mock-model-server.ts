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

/** Deterministic instruction-aware rewriting so demo logs are not four identical lines. */
function rewriteForInstruction(instruction: string): string {
  if (/压缩|精简|缩短|一句话/.test(instruction)) return '核验结论应保留可回验的来源指针，论断须与原文逐字对应。';
  if (/扩写|补充|展开|增加/.test(instruction)) return '建议在现有论断之后补充一段出处说明，明确适用范围与证据边界，并保留可回验的来源指针。';
  if (/公文|正式|语体|风格/.test(instruction)) return '本项证据链应严格对应原文表述，引用内容与来源指针一并保留，未核实部分不作确定性表述。';
  if (/续写|接着|结尾/.test(instruction)) return '综上，相关判断仍以可回验的原文片段为限，超出证据范围的部分应标注为待核。';
  return '证据写作必须保留可回验的来源指针，任何论断都应能回溯到原文。';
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
    // Follow the verifier prompt's rule: external tiers are comparison-only.
    const externalOnly = /tier:\s*(web|mcp)\b/.test(user);
    const instruction = firstMatch(user, /INSTRUCTION:\n([^\n]+)/)
      || firstMatch(user, /CLAIM:\n([^\n]+)/);
    const content = JSON.stringify(
      isCowriter
        ? {
            text: rewriteForInstruction(instruction),
            evidence: quote ? [{ passageId, quote }] : [],
            conditions: '仅依据当前项目知识库的本地片段',
            note: `mock：按指令「${instruction.slice(0, 40)}」生成并保留出处`,
          }
        : isVerifier
          ? {
              verdict: externalOnly ? 'qualify' : 'support',
              reason: externalOnly ? 'mock：外部层级仅供比对，需人工独立核实' : 'mock：原文支持该论断',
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
