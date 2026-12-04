export type Verdict = 'support' | 'contradict' | 'qualify' | 'unclear';

export interface EvidenceCardView {
  id: number;
  passageId?: number;
  draftId: number | null;
  claim: string;
  verdict: Verdict;
  path: string;
  page: number;
  sourceKind?: 'local' | 'sag';
  lineStart?: number;
  lineEnd?: number;
  quote: string;
  quoteExact: boolean;
  confidence: number;
  suggestion?: string;
  suggestionSource?: '' | 'model' | 'rule';
  suggestionTarget?: string;
  suggestionStatus?: 'pending' | 'accepted' | 'dismissed';
}

export interface CardSuggestion {
  text: string;
  source: '' | 'model' | 'rule';
  target: string;
}

export interface VerifyResponse {
  ok: boolean;
  error?: string;
  hint?: string;
  claim?: string;
  verdict?: Verdict;
  reason?: string;
  confidence?: number;
  suggestion?: CardSuggestion;
  evidenceCards?: EvidenceCardView[];
  rejected?: unknown[];
  cache?: { hit: boolean };
}
