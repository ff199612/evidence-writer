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

/** Pick the passage and sentence that actually carry the claim's decisive numbers. */
function pickEvidence(user: string, claim: string): { passageId: number; quote: string } {
  const fallbackId = Number(firstMatch(user, /passageId:\s*(\d+)/) || 1);
  const blocks = user.split(/--- passage \d+ ---/).slice(1);
  if (blocks.length === 0) return { passageId: fallbackId, quote: pickQuote(user, claim) };
  const digits = claim.replace(/[,\s]/g, '').match(/\d{3,}/g) ?? [];
  const claimGrams = bigrams(claim);
  let best = { passageId: fallbackId, quote: '', score: -1 };
  for (const block of blocks) {
    const id = Number(firstMatch(block, /passageId:\s*(\d+)/) || fallbackId);
    const text = block.split('text:\n')[1] ?? '';
    const quote = pickQuote(`text:\n${text}`, claim);
    if (!quote) continue;
    const quoteGrams = bigrams(quote);
    let score = 0;
    for (const gram of claimGrams) if (quoteGrams.has(gram)) score += 1;
    const normalized = quote.replace(/[,\s]/g, '');
    for (const digit of digits) if (normalized.includes(digit)) score += 10;
    if (score > best.score) best = { passageId: id, quote, score };
  }
  return { passageId: best.passageId, quote: best.quote };
}

function bigrams(value: string): Set<string> {
  const chars = value.replace(/[^\u4e00-\u9fff]/g, '');
  const grams = new Set<string>();
  for (let i = 0; i + 1 < chars.length; i += 1) grams.add(chars.slice(i, i + 2));
  return grams;
}

/**
 * Pick a real sentence from the supplied passage instead of blindly taking the
 * first line (which is often a Markdown rule such as `---`). Prefer the sentence
 * sharing the most bigrams with the claim so the citation is both verbatim and
 * actually about the assertion.
 */
function pickQuote(user: string, claim: string): string {
  const raw = (user.split('text:\n')[1] ?? '').slice(0, 6_000);
  const sentences: string[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || /^(?:---|#{1,6}\s|>|\*{3,}|passageId:|source:|offset:|heading:|tier:|self:)/.test(trimmed)) continue;
    for (const sentence of trimmed.split(/(?<=[。！？；;])/)) {
      if (sentence.trim().length >= 12) sentences.push(sentence.trim());
    }
  }
  if (sentences.length === 0) return '';
  const claimGrams = bigrams(claim);
  let best = sentences[0];
  let bestScore = -1;
  for (const sentence of sentences) {
    const grams = bigrams(sentence);
    let shared = 0;
    for (const gram of claimGrams) if (grams.has(gram)) shared += 1;
    if (shared > bestScore) { best = sentence; bestScore = shared; }
  }
  return best.slice(0, 60);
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
    const isVerifier = system.includes('evidence verifier');
    const isCowriter = system.includes('inline co-writer');
    // Follow the verifier prompt's rule: external tiers are comparison-only.
    const externalOnly = /tier:\s*(web|mcp)\b/.test(user);
    const instruction = firstMatch(user, /INSTRUCTION:\n([^\n]+)/)
      || firstMatch(user, /CLAIM:\n([^\n]+)/);
    const claim = firstMatch(user, /CLAIM:\n([^\n]+)/) || instruction;
    const picked = pickEvidence(user, claim);
    const passageId = picked.passageId;
    const quote = picked.quote;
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
