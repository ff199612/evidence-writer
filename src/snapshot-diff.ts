/**
 * Version diff for manuscript snapshots.
 *
 * The add-in stores a snapshot before and after every AI write, plus one when
 * the document is opened. That lets us attribute each stretch of change:
 *
 *   open ──[AI write]──> post-ai ──[author's hand]──> current
 *
 * A diff between two snapshots is a single origin (the later snapshot's). A
 * diff between the last post-ai snapshot and the live body is the author's own
 * hand — the most valuable data in the whole loop, previously discarded.
 *
 * Algorithm: paragraph-level LCS keeps the comparison cheap and aligned to the
 * unit an editor thinks in. Adjacent delete+insert blocks are refined with a
 * character-level LCS so a one-word fix does not show as a whole paragraph
 * rewrite. Both levels degrade gracefully: oversized blocks fall back to a
 * whole-block replacement rather than an O(n*m) blow-up.
 */

export type DiffOp = 'equal' | 'insert' | 'delete';

export interface DiffSegment {
  op: DiffOp;
  text: string;
}

/** Above this many characters a block is replaced wholesale, not char-diffed. */
const CHAR_DIFF_LIMIT = 1200;
/** Above this many paragraphs we skip char refinement entirely. */
const PARA_DIFF_LIMIT = 1200;

function splitParagraphs(text: string): string[] {
  if (!text) return [];
  // Keep the separator attached to the paragraph so rejoin is lossless.
  const lines = text.split('\n');
  return lines.map((line, i) => (i < lines.length - 1 ? `${line}\n` : line));
}

/** Classic LCS backtrack. Returns aligned pairs: null marks an insertion/deletion. */
function lcsPairs<T>(a: T[], b: T[]): Array<[T | null, T | null]> {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  // DP table of lengths; (n+1)*(m+1) cells, guarded by the caller's limits.
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const pairs: Array<[T | null, T | null]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([a[i], b[j]]);
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      pairs.push([a[i], null]);
      i++;
    } else {
      pairs.push([null, b[j]]);
      j++;
    }
  }
  while (i < n) { pairs.push([a[i], null]); i++; }
  while (j < m) { pairs.push([null, b[j]]); j++; }
  return pairs;
}

function charDiff(before: string, after: string): DiffSegment[] {
  if (!before) return after ? [{ op: 'insert', text: after }] : [];
  if (!after) return [{ op: 'delete', text: before }];
  if (before.length > CHAR_DIFF_LIMIT || after.length > CHAR_DIFF_LIMIT) {
    return [
      { op: 'delete', text: before },
      { op: 'insert', text: after },
    ];
  }
  const a = Array.from(before);
  const b = Array.from(after);
  const out: DiffSegment[] = [];
  const push = (op: DiffOp, ch: string) => {
    const last = out[out.length - 1];
    if (last && last.op === op) last.text += ch;
    else out.push({ op, text: ch });
  };
  for (const [x, y] of lcsPairs(a, b)) {
    if (x === y && x !== null) push('equal', x);
    else {
      if (x !== null) push('delete', x);
      if (y !== null) push('insert', y);
    }
  }
  return out;
}

/**
 * Diff two bodies into ordered segments.
 *
 * `equal` segments are the untouched majority; `insert`/`delete` segments mark
 * the change. The caller maps `insert` to "added by X" and `delete` to "removed
 * from X" using the later snapshot's origin, so one diff call always has one
 * author attribution. For a mixed view, diff consecutive snapshot pairs and
 * concatenate.
 */
export function diffTexts(before: string, after: string): DiffSegment[] {
  if (before === after) return before ? [{ op: 'equal', text: before }] : [];
  const aParas = splitParagraphs(before);
  const bParas = splitParagraphs(after);

  if (aParas.length > PARA_DIFF_LIMIT || bParas.length > PARA_DIFF_LIMIT) {
    return [
      ...(before ? [{ op: 'delete' as const, text: before }] : []),
      ...(after ? [{ op: 'insert' as const, text: after }] : []),
    ];
  }

  const pairs = lcsPairs(aParas, bParas);
  const out: DiffSegment[] = [];
  let k = 0;
  while (k < pairs.length) {
    const [x, y] = pairs[k];
    if (x === y && x !== null) {
      const last = out[out.length - 1];
      if (last && last.op === 'equal') last.text += x;
      else out.push({ op: 'equal', text: x });
      k++;
      continue;
    }
    // Collect a maximal run of non-equal paragraphs on both sides.
    const removed: string[] = [];
    const added: string[] = [];
    while (k < pairs.length && (pairs[k][0] === null || pairs[k][1] === null)) {
      const [px, py] = pairs[k];
      if (px !== null) removed.push(px);
      if (py !== null) added.push(py);
      k++;
    }
    const oldText = removed.join('');
    const newText = added.join('');
    if (removed.length === 1 && added.length === 1) {
      out.push(...charDiff(oldText, newText));
    } else if (!oldText) {
      out.push({ op: 'insert', text: newText });
    } else if (!newText) {
      out.push({ op: 'delete', text: oldText });
    } else {
      out.push({ op: 'delete', text: oldText });
      out.push({ op: 'insert', text: newText });
    }
  }
  return mergeAdjacent(out);
}

function mergeAdjacent(segments: DiffSegment[]): DiffSegment[] {
  const out: DiffSegment[] = [];
  for (const seg of segments) {
    if (!seg.text) continue;
    const last = out[out.length - 1];
    if (last && last.op === seg.op) last.text += seg.text;
    else out.push({ ...seg });
  }
  return out;
}

/** Compact stats for a diff, used by the UI to size the change before rendering. */
export function diffStats(segments: DiffSegment[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const seg of segments) {
    if (seg.op === 'insert') added += Array.from(seg.text).length;
    if (seg.op === 'delete') removed += Array.from(seg.text).length;
  }
  return { added, removed };
}
