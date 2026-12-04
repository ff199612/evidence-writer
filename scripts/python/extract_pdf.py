"""Extract PDF text with page and block structure. Outputs JSON to stdout.

Usage: python extract_pdf.py <pdf_path> [--max-chars N]

Output schema:
{
  "ok": true,
  "path": "...",
  "pageCount": 12,
  "charCount": 45000,
  "pages": [
    {"page": 1, "text": "...", "blocks": [{"bbox": [...], "text": "..."}]}
  ],
  "text": "concatenated text with page separators"
}
"""
import json
import sys
import warnings

warnings.filterwarnings("ignore", category=FutureWarning)

try:
    import pymupdf as fitz
except ImportError:
    import fitz  # type: ignore


def main() -> int:
    args = sys.argv[1:]
    if not args:
        print(json.dumps({"ok": False, "error": "missing pdf path"}, ensure_ascii=False))
        return 1

    path = args[0]
    try:
        doc = fitz.open(path)
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"cannot open pdf: {exc}"}, ensure_ascii=False))
        return 1

    pages = []
    text_parts = []
    for index, page in enumerate(doc):
        raw_blocks = page.get_text("blocks", sort=True) or []
        blocks = []
        page_text_parts = []
        for block in raw_blocks:
            if len(block) < 5:
                continue
            x0, y0, x1, y1, block_text, *_ = block
            if not isinstance(block_text, str) or not block_text.strip():
                continue
            blocks.append({
                "bbox": [round(float(x0), 1), round(float(y0), 1), round(float(x1), 1), round(float(y1), 1)],
                "text": block_text.rstrip(),
            })
            page_text_parts.append(block_text.rstrip())

        page_text = "\n".join(page_text_parts)
        pages.append({"page": index + 1, "text": page_text, "blocks": blocks})
        text_parts.append(f"[PAGE {index + 1}]\n{page_text}")

    doc.close()
    result = {
        "ok": True,
        "path": path,
        "pageCount": len(pages),
        "charCount": sum(len(p["text"]) for p in pages),
        "pages": pages,
        "text": "\n\n".join(text_parts),
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
