/** Pure helpers for card "one-click adopt"; no DOM or model access. */

export function escapeHtmlText(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch] ?? ch);
}

interface TextBlock {
  isTextblock: boolean;
  textContent: string;
}

interface TextRangeHost {
  state: {
    doc: {
      descendants(callback: (node: TextBlock, pos: number) => boolean | void): void;
    };
  };
}

/**
 * Locate an exact (or whitespace-normalised) manuscript substring in a text block.
 * Only the matching text is replaced, so trailing evidence-ref marks survive.
 */
export function locateTextRange(host: TextRangeHost, needle: string): { from: number; to: number } | null {
  const target = needle.replace(/\s+/g, ' ').trim();
  if (!target) return null;
  let found: { from: number; to: number } | null = null;
  let ambiguous = false;
  host.state.doc.descendants((node, pos) => {
    if (found || ambiguous || !node.isTextblock) return !found && !ambiguous;
    const text = node.textContent;
    if (!text.trim()) return true;
    const exact = text.indexOf(target);
    if (exact >= 0) {
      // Refuse to guess when the same sentence appears twice in one block.
      if (text.indexOf(target, exact + 1) >= 0) ambiguous = true;
      else found = { from: pos + 1 + exact, to: pos + 1 + exact + target.length };
      return false;
    }
    const positions: number[] = [];
    let compact = '';
    for (let index = 0; index < text.length; index += 1) {
      if (/\s/.test(text[index])) continue;
      compact += text[index];
      positions.push(index);
    }
    const compactNeedle = target.replace(/\s+/g, '');
    const match = compact.indexOf(compactNeedle);
    if (match >= 0) {
      if (compact.indexOf(compactNeedle, match + 1) >= 0) ambiguous = true;
      else found = {
        from: pos + 1 + positions[match],
        to: pos + 1 + positions[match + compactNeedle.length - 1] + 1,
      };
      return false;
    }
    return true;
  });
  return ambiguous ? null : found;
}
