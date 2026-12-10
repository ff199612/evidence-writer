// Tool registry: every transport (MCP stdio, HTTP, web API) serves this one list.
// Handlers live in ./defs/*; shared helpers live in ./context, ./schema, ./chunking,
// ./retrieval, ./verification and ./prompting.

import type { ToolDefinition } from './context.js';
import { createLibraryTool, listLibrariesTool, importTextTool, importPdfTool } from './defs/library.js';
import { searchEvidenceTool, searchTieredTool, readPassageTool } from './defs/search.js';
import { verifyClaimTool, verifyDocumentTool, detectConflictsTool, resolveConflictTool, reopenConflictTool, checkCitationsTool } from './defs/verify.js';
import { draftWithEvidenceTool, suggestEvidenceTool, askWithContextTool, polishWithEvidenceTool, autocompleteTool, continueWritingTool, cowriteTool, listCowriteLogTool } from './defs/writing.js';
import { proofreadTextTool, proofreadDocumentTool } from './defs/proofread.js';
import { parseReferencesTool, getUsageTool, auditLibraryTool, exportVerificationBundleTool, importVerificationBundleTool } from './defs/meta.js';

export { clauseScopedFts } from './retrieval.js';
export { classifyEpistemicStatus } from './verification.js';
export type { ToolContext, ToolDefinition } from './context.js';

/** Ordered manifest: the array order is the order clients see the tools in. */
export const tools: ToolDefinition[] = [
  createLibraryTool,
  listLibrariesTool,
  importTextTool,
  importPdfTool,
  searchEvidenceTool,
  searchTieredTool,
  readPassageTool,
  verifyClaimTool,
  draftWithEvidenceTool,
  verifyDocumentTool,
  detectConflictsTool,
  resolveConflictTool,
  reopenConflictTool,
  checkCitationsTool,
  suggestEvidenceTool,
  askWithContextTool,
  polishWithEvidenceTool,
  autocompleteTool,
  continueWritingTool,
  parseReferencesTool,
  getUsageTool,
  auditLibraryTool,
  exportVerificationBundleTool,
  importVerificationBundleTool,
  cowriteTool,
  listCowriteLogTool,
  // Proofreading sits after verification in the manifest: it answers a different
  // question (is the writing sound?) and should not be mistaken for a fact check.
  proofreadTextTool,
  proofreadDocumentTool,
];

export function findTool(name: string): ToolDefinition | undefined {
  return tools.find((tool) => tool.name === name);
}
