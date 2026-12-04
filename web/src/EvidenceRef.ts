import { Mark, mergeAttributes } from '@tiptap/core';

/** Inline citation mark. Carries the five-part source pointer from the evidence layer. */
export const EvidenceRef = Mark.create({
  name: 'evidenceRef',
  inclusive: false,
  excludes: '',

  addAttributes() {
    return {
      passageId: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-passage-id'),
        renderHTML: (attributes) => attributes.passageId ? { 'data-passage-id': String(attributes.passageId) } : {},
      },
      fileHash: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-file-hash'),
        renderHTML: (attributes) => attributes.fileHash ? { 'data-file-hash': String(attributes.fileHash) } : {},
      },
      page: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-page'),
        renderHTML: (attributes) => attributes.page ? { 'data-page': String(attributes.page) } : {},
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-evidence-ref]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, {
      'data-evidence-ref': '',
      class: 'evidence-ref',
    }), 0];
  },
});
