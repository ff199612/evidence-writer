"""Generate a small 2-page PDF fixture for tests (PyMuPDF required)."""
import sys
import warnings

warnings.filterwarnings("ignore", category=FutureWarning)
try:
    import pymupdf as fitz
except ImportError:
    import fitz  # type: ignore

output = sys.argv[1] if len(sys.argv) > 1 else "fixture.pdf"
doc = fitz.open()
p1 = doc.new_page()
p1.insert_text((72, 90), "Chapter 1 Introduction", fontsize=16)
p1.insert_text((72, 130), "Evidence grounding requires verifiable source passages.", fontsize=11)
p1.insert_text((72, 150), "Every claim should carry a stable citation pointer.", fontsize=11)
p2 = doc.new_page()
p2.insert_text((72, 90), "Chapter 2 Methods", fontsize=16)
p2.insert_text((72, 130), "We index PDF pages with character offsets and file hashes.", fontsize=11)
doc.save(output)
doc.close()
