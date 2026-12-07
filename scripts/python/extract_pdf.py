"""Extract PDF text with page and block structure. Outputs JSON to stdout.

Usage: python extract_pdf.py <pdf_path> [--max-chars N] [--render-pages 1-5,9,12]

Output schema:
{
  "ok": true,
  "path": "...",
  "pageCount": 12,
  "charCount": 45000,
  "quality": {"readable": true, "readableRatio": 0.9, "garbledRatio": 0.01,
              "commonChars": 100, "rareChars": 1, "totalChars": 112},
  "pages": [
    {"page": 1, "text": "...", "blocks": [...], "quality": {...}}
  ],
  "images": [{"page": 1, "base64": "..."}],
  "text": "concatenated text with page separators"
}
"""
import base64
import json
import sys
import warnings

warnings.filterwarnings("ignore", category=FutureWarning)

try:
    import pymupdf as fitz
except ImportError:
    import fitz  # type: ignore


COMMON_PUNCTUATION = set("，。！？；：、（）《》【】“”‘’—…·.,;:!?()[]{}<>\"'/-_+=@#$%&~`\u3000")


def text_quality(text: str) -> dict:
    """Detect broken font CMaps: mostly rare Ext-A/symbol code points."""
    sample = text[:20000]
    counted = [char for char in sample if not char.isspace()]
    common = 0
    rare = 0
    for char in counted:
        code = ord(char)
        is_common = (
            char.isascii()
            or 0x4E00 <= code <= 0x9FFF
            or 0x3040 <= code <= 0x30FF
            or 0xAC00 <= code <= 0xD7AF
            or char in COMMON_PUNCTUATION
            or 0x3000 <= code <= 0x303F
        )
        if is_common:
            common += 1
        else:
            rare += 1
    # Broken CMaps are often rendered as runs of middle dots. A normal document
    # uses this punctuation sparingly, so treat a dense run as garbage too.
    middle_dots = sum(1 for char in counted if char in "·•")
    if counted and middle_dots / len(counted) > 0.1:
        common -= middle_dots
        rare += middle_dots
    total = len(counted)
    readable_ratio = common / total if total else 0.0
    garbled_ratio = rare / total if total else 0.0
    return {
        "readable": total >= 20 and readable_ratio >= 0.5 and garbled_ratio <= 0.3,
        "readableRatio": round(readable_ratio, 4),
        "garbledRatio": round(garbled_ratio, 4),
        "commonChars": common,
        "rareChars": rare,
        "totalChars": total,
    }


def parse_page_ranges(raw: str) -> set:
    result = set()
    for part in raw.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            start_text, end_text = part.split("-", 1)
            try:
                start, end = int(start_text), int(end_text)
            except ValueError:
                continue
            if start > end:
                start, end = end, start
            result.update(range(max(1, start), max(1, end) + 1))
        else:
            try:
                value = int(part)
            except ValueError:
                continue
            if value > 0:
                result.add(value)
    return result


def main() -> int:
    args = sys.argv[1:]
    if not args:
        print(json.dumps({"ok": False, "error": "missing pdf path"}, ensure_ascii=False))
        return 1

    path = args[0]
    render_pages = set()
    if "--render-pages" in args:
        index = args.index("--render-pages")
        if index + 1 < len(args):
            render_pages = parse_page_ranges(args[index + 1])

    try:
        doc = fitz.open(path)
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"cannot open pdf: {exc}"}, ensure_ascii=False))
        return 1

    pages = []
    images = []
    text_parts = []
    for index, page in enumerate(doc):
        page_number = index + 1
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
        pages.append({
            "page": page_number,
            "text": page_text,
            "blocks": blocks,
            "quality": text_quality(page_text),
        })
        text_parts.append(f"[PAGE {page_number}]\n{page_text}")
        if page_number in render_pages:
            pixmap = page.get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
            images.append({
                "page": page_number,
                "base64": base64.b64encode(pixmap.tobytes("png")).decode("ascii"),
            })

    doc.close()
    full_text = "\n\n".join(text_parts)
    result = {
        "ok": True,
        "path": path,
        "pageCount": len(pages),
        "charCount": sum(len(p["text"]) for p in pages),
        "quality": text_quality("\n".join(p["text"] for p in pages)),
        "pages": pages,
        "images": images,
        "text": full_text,
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
