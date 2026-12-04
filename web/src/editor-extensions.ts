import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

/**
 * Font size as a TextStyle attribute. Keeping it global (rather than a separate
 * mark) means size, family and color compose on the same textStyle mark.
 */
export const FontSize = Extension.create({
  name: 'fontSize',
  addGlobalAttributes() {
    return [{
      types: ['textStyle'],
      attributes: {
        fontSize: {
          default: null,
          parseHTML: (element: HTMLElement) => element.style.fontSize || null,
          renderHTML: (attributes: Record<string, unknown>) => attributes.fontSize
            ? { style: `font-size: ${String(attributes.fontSize)}` }
            : {},
        },
      },
    }];
  },
});

export function setFontSize(editor: Editor, size: string | null): void {
  editor.chain().focus().setMark('textStyle', { fontSize: size }).run();
}

export function clearInlineFormat(editor: Editor): void {
  editor.chain().focus().unsetAllMarks().setParagraph().run();
}

/** Find-panel highlight. Search text is passed through a transaction meta. */
export const findHighlightKey = new PluginKey<DecorationSet>('findHighlight');

export const FindHighlight = Extension.create({
  name: 'findHighlight',
  addProseMirrorPlugins() {
    return [new Plugin<DecorationSet>({
      key: findHighlightKey,
      state: {
        init: () => DecorationSet.empty,
        apply(tr, old) {
          const query = tr.getMeta(findHighlightKey) as { text: string } | undefined;
          if (query) {
            if (!query.text) return DecorationSet.empty;
            const marks: Decoration[] = [];
            const lower = query.text.toLocaleLowerCase();
            tr.doc.descendants((node, position) => {
              if (!node.isText || !node.text) return;
              const haystack = node.text.toLocaleLowerCase();
              let start = haystack.indexOf(lower);
              while (start >= 0) {
                marks.push(Decoration.inline(
                  position + start,
                  position + start + query.text.length,
                  { class: 'find-match' }
                ));
                start = haystack.indexOf(lower, start + Math.max(1, query.text.length));
              }
            });
            return DecorationSet.create(tr.doc, marks);
          }
          return old.map(tr.mapping, tr.doc);
        },
      },
      props: {
        decorations(state) { return findHighlightKey.getState(state); },
      },
    })];
  },
});

export interface FindMatch {
  from: number;
  to: number;
}

/** All literal, case-insensitive matches of needle in the current document. */
export function findMatches(editor: Editor, needle: string): FindMatch[] {
  const text = needle.toLocaleLowerCase();
  if (!text) return [];
  const matches: FindMatch[] = [];
  editor.state.doc.descendants((node, position) => {
    if (!node.isText || !node.text) return;
    const haystack = node.text.toLocaleLowerCase();
    let start = haystack.indexOf(text);
    while (start >= 0) {
      matches.push({ from: position + start, to: position + start + needle.length });
      start = haystack.indexOf(text, start + Math.max(1, needle.length));
    }
  });
  return matches;
}
