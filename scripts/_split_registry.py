"""Split src/tools/registry.ts into focused modules without changing behaviour.

Stage 1: move every helper above the `tools` array into src/tools/*.ts and leave
registry.ts holding the tool definitions + findTool (barrel re-exports keep the
public surface identical).
"""
import io
import re

SRC = 'src/tools/registry.ts'
raw = io.open(SRC, encoding='utf-8').read()
lines = raw.split('\n')

TOOLS_MARK = 'export const tools: ToolDefinition[] = ['
tools_start = next(i for i, l in enumerate(lines) if l.startswith(TOOLS_MARK))

DECL = re.compile(r'^(?:export\s+)?(?:async\s+)?(?:function|const|let|interface|type|class)\s+([A-Za-z_$][\w$]*)')

starts = []
for i, line in enumerate(lines[:tools_start]):
    m = DECL.match(line)
    if m:
        starts.append((i, m.group(1)))

MODULES = {
    'context': ['webConfig', 'ToolContext', 'ToolDefinition', 'parseJsonArray', 'parseJsonObject', 'localHit'],
    'schema': ['listLibrariesSchema', 'createLibrarySchema', 'TIER_VALUES', 'MIN_RELIABLE_OCR_CHARS',
               'evidenceScopeShape', 'searchTieredSchema', 'searchEvidenceSchema', 'readPassageSchema',
               'importTextSchema', 'importPdfSchema', 'verifyClaimSchema', 'draftWithEvidenceSchema',
               'verifyDocumentSchema', 'detectConflictsSchema', 'resolveConflictSchema',
               'reopenConflictSchema', 'checkCitationsSchema', 'suggestEvidenceSchema',
               'askWithContextSchema', 'polishWithEvidenceSchema', 'autocompleteSchema',
               'continueWritingSchema', 'cowriteSchema', 'listCowriteLogSchema', 'parseReferencesSchema',
               'getUsageSchema', 'exportVerificationBundleSchema', 'importVerificationBundleSchema',
               'auditLibrarySchema', 'EvidenceTier', 'EvidenceScopeInput'],
    'chunking': ['cleanChunkText', 'headingFromQuote', 'headingForCitation', 'headingInText',
                 'headingFromBlock', 'TextChunk', 'chunkText', 'DEFAULT_CHUNK_OVERLAP', 'applyOverlap',
                 'findSentenceCut', 'parsePageRangeSpec', 'escapeFtsQuery'],
    'retrieval': ['defaultTiers', 'collectLiveMcp', 'collectLiveWeb', 'resolveLocalLibraryIds',
                  'queryKeywords', 'clauseScopedFts', 'RetrievalTrace', 'multihopLocalRecall',
                  'collectEvidence', 'RERANK_WINDOW', 'POINTER_LIMIT', 'neededForExternal'],
    'verification': ['VERIFICATION_ALGO_VERSION', 'verificationCacheKey', 'readVerificationCache',
                     'saveVerificationCache', 'markSelfReference', 'isIndependentEvidence',
                     'downgradeSelfReference', 'extractReferenceMetadata', 'CitationMarker',
                     'extractCitationMarkers', 'classifyEpistemicStatus', 'extractConditions'],
    'prompting': ['contextCharBudget', 'evidenceBlock', 'emptyDistribution', 'preview', 'modelMeta',
                  'monthStartUtc', 'assertQuota', 'recordModelUsage', 'cardsFromCitations', 'publicCard',
                  'VERIFY_SYSTEM', 'COWRITE_SYSTEM', 'DRAFT_SYSTEM', 'ASK_SYSTEM', 'POLISH_SYSTEM',
                  'AUTOCOMPLETE_SYSTEM', 'CONTINUE_SYSTEM'],
}

owner = {}
for mod, names in MODULES.items():
    for n in names:
        assert n not in owner, n
        owner[n] = mod

bodies = {}
unassigned = []
for idx, (start, name) in enumerate(starts):
    end = starts[idx + 1][0] if idx + 1 < len(starts) else tools_start
    # pull a directly-attached comment block above the declaration into the chunk
    s = start
    while s > 0 and re.match(r'^\s*(//|/\*|\*)', lines[s - 1]):
        s -= 1
    text = '\n'.join(lines[s:end]).rstrip('\n')
    if name in owner:
        bodies.setdefault(owner[name], []).append(text)
    else:
        unassigned.append(name)

assert not unassigned, unassigned

# ---- imports -------------------------------------------------------------
preamble = '\n'.join(lines[:starts[0][0]])

# Scan line-wise: an import statement starts at column 0 with `import` and runs
# until the line that ends with ';'. A single lazy regex mis-merges the
# multi-line `import { ... } from '../evidence.js'` block.
import_stmts = []
_p = 0
_plines = preamble.split('\n')
while _p < len(_plines):
    if _plines[_p].startswith('import '):
        buf = [_plines[_p]]
        while not buf[-1].rstrip().endswith(';') and _p + 1 < len(_plines):
            _p += 1
            buf.append(_plines[_p])
        import_stmts.append('\n'.join(buf))
    _p += 1

BARE = re.compile(r'^import\s+([A-Za-z_$][\w$]*)\s*(?:,|from)')
NAMED = re.compile(r'\{([\s\S]*)\}')


def names_of(stmt):
    out = []
    m = BARE.match(stmt)
    if m:
        out.append(m.group(1))
    m = NAMED.search(stmt)
    if m:
        for part in m.group(1).split(','):
            part = part.strip()
            if not part:
                continue
            part = re.sub(r'^type\s+', '', part)
            if ' as ' in part:
                out.append(part.split(' as ')[1].strip())
            else:
                out.append(part.split(':')[0].strip())
    return out


def strip_noise(text):
    text = re.sub(r'/\*[\s\S]*?\*/', ' ', text)
    text = re.sub(r'//[^\n]*', ' ', text)
    return text


def uses(body, ident):
    return re.search(r'\b%s\b' % re.escape(ident), strip_noise(body)) is not None


def build_imports(body, extra_siblings):
    """Keep only the original imports this module actually references."""
    kept = []
    for stmt in import_stmts:
        ns = names_of(stmt)
        if any(uses(body, n) for n in ns):
            kept.append(stmt if not stmt.endswith(' ') else stmt.rstrip())
    for mod, syms in extra_siblings.items():
        need = [s for s in syms if uses(body, s)]
        if need:
            kept.append("import { %s } from './%s.js';" % (', '.join(sorted(need)), mod))
    return kept


def exportize(text):
    text = re.sub(r'^(?:async\s+)?function ', lambda m: 'export ' + m.group(0), text, flags=re.M)
    text = re.sub(r'^const ', 'export const ', text, flags=re.M)
    text = re.sub(r'^interface ', 'export interface ', text, flags=re.M)
    text = re.sub(r'^type ', 'export type ', text, flags=re.M)
    # avoid double "export export"
    return text.replace('export export ', 'export ')


HEADER = {
    'context': 'Tool contract shared by every tool definition (`ToolContext`, `ToolDefinition`) plus the\nsmall JSON/row helpers the handlers reuse.\n',
    'schema': 'Zod schemas for every tool, the shared tier vocabulary, and the evidence-scope shape.\nSchemas live apart from handlers so a tool signature can be reviewed without the body.\n',
    'chunking': 'Text chunking and passage-locating helpers: sentence-aware splitting, overlap stitching,\npage-range parsing and FTS query escaping.\n',
    'retrieval': 'Evidence retrieval ladder: local FTS + multihop recall, live MCP, opt-in web, and the\nfusion/rerank stage that decides which passages reach the model.\n',
    'verification': 'Verification bookkeeping: cache keys, self-reference marking, epistemic classification and\ncitation-marker extraction.\n',
    'prompting': 'Prompt assembly and result shaping: context budgeting, evidence blocks, usage/quota\naccounting, and the system prompts for each model-backed tool.\n',
}

written = {}
for mod, chunks in bodies.items():
    body = '\n\n'.join(chunks)
    siblings = {m: MODULES[m] for m in MODULES if m != mod}
    imports = build_imports(body, siblings)
    out = '// %s\n' % HEADER[mod].replace('\n', '\n// ').rstrip('// ')
    out += '\n'.join(imports) + '\n\n' + exportize(body) + '\n'
    path = 'src/tools/%s.ts' % mod
    io.open(path, 'w', encoding='utf-8', newline='\n').write(out)
    written[mod] = len(out.split('\n'))
    print('wrote', path, written[mod], 'lines')

# ---- registry.ts ---------------------------------------------------------
rest = '\n'.join(lines[tools_start:])
siblings = {m: MODULES[m] for m in MODULES}
imports = build_imports(rest, siblings)
reexports = []
for mod, syms in MODULES.items():
    need = [s for s in syms if uses(rest, s) and s not in ('ToolContext', 'ToolDefinition',
                                                            'clauseScopedFts', 'classifyEpistemicStatus')]
    if need:
        reexports.append("export { %s } from './%s.js';" % (', '.join(sorted(need)), mod))
# Public surface other modules and tests import from './registry.js'.
reexports.append("export { clauseScopedFts } from './retrieval.js';")
reexports.append("export { classifyEpistemicStatus } from './verification.js';")
reexports.append("export type { ToolContext, ToolDefinition } from './context.js';")

out = '// Tool registry: the single list every transport (MCP stdio, HTTP, web API) serves from.\n'
out += '// Handlers live here; helpers live in ./context, ./schema, ./retrieval, ./verification, ./prompting.\n\n'
out += '\n'.join(imports) + '\n'
out += '\n'.join(r for r in reexports if r) + '\n\n'
out += rest.rstrip('\n') + '\n'
io.open('src/tools/registry.ts', 'w', encoding='utf-8', newline='\n').write(out)
print('registry.ts now', len(out.split('\n')), 'lines')
