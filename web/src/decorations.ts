import { Extension } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { findKeywordRanges, type ParagraphMark } from './decoration-data';

export interface DecorationOptions {
  marks: ParagraphMark[];
  keywords: string[];
}

export const editorDecorationsKey = new PluginKey<DecorationSet>('evidenceWriterDecorations');

const verdictLabels: Record<string, string> = {
  support: '支持',
  contradict: '矛盾',
  qualify: '需限定',
  unclear: '未厘清',
};

function gutterWidget(mark: ParagraphMark): HTMLElement {
  const widget = document.createElement('span');
  widget.className = `verify-gutter ${mark.verdict}`;
  widget.setAttribute('data-verify-index', String(mark.index));
  widget.setAttribute('contenteditable', 'false');
  widget.setAttribute('title', `§${mark.index} ${verdictLabels[mark.verdict] ?? mark.verdict} · ${mark.count} 条可回验证据，点击查看对照`);
  widget.textContent = String(mark.count);
  return widget;
}

function buildDecorations(doc: ProseMirrorNode, options: DecorationOptions): DecorationSet {
  const decorations: Decoration[] = [];
  const byIndex = new Map(options.marks.map((mark) => [mark.index, mark]));
  let paragraphIndex = 0;

  doc.descendants((node, position) => {
    if (node.type.name === 'paragraph' && node.textContent.trim()) {
      paragraphIndex += 1;
      const mark = byIndex.get(paragraphIndex);
      if (mark) {
        decorations.push(Decoration.widget(position + 1, gutterWidget(mark), {
          side: -1,
          key: `verify-${mark.index}-${mark.verdict}-${mark.count}`,
        }));
      }
    }
    return true;
  });

  if (options.keywords.length > 0) {
    doc.descendants((node, position) => {
      if (!node.isText || !node.text) return true;
      for (const range of findKeywordRanges(node.text, options.keywords)) {
        decorations.push(Decoration.inline(position + range.start, position + range.end, {
          class: 'recall-keyword',
          'data-keyword': range.keyword,
          title: `召回关键词：${range.keyword}`,
        }));
      }
      return true;
    });
  }

  return DecorationSet.create(doc, decorations);
}

/**
 * Client-only decorations: verification gutter + recall keyword highlights.
 * Data is pushed from React with a transaction meta, so the editor instance
 * is never rebuilt while typing.
 */
export const editorDecorations = Extension.create<DecorationOptions>({
  name: 'editorDecorations',

  addOptions() {
    return { marks: [], keywords: [] };
  },

  addProseMirrorPlugins() {
    const options = this.options;
    return [
      new Plugin<DecorationSet>({
        key: editorDecorationsKey,
        state: {
          init: (_config, state) => buildDecorations(state.doc, options),
          apply: (tr, previous, _oldState, newState) => {
            const pushed = tr.getMeta(editorDecorationsKey) as Partial<DecorationOptions> | undefined;
            if (pushed) {
              return buildDecorations(newState.doc, { ...options, ...pushed });
            }
            return tr.docChanged ? previous.map(tr.mapping, tr.doc) : previous;
          },
        },
        props: {
          decorations: (state) => editorDecorationsKey.getState(state),
        },
      }),
    ];
  },
});
