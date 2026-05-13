"""
Docling extraction backend for the PDF editor.

- /extract  : returns per-span style data (font, bold, italic, size, bbox)
              extracted with PyMuPDF (low-level glyph metadata that Docling
              itself does not expose), optionally enriched with Docling's
              semantic labels (heading, emphasis...).
- /health   : liveness probe.

Designed for Hugging Face Spaces (Docker SDK, port 7860).
"""
from __future__ import annotations

import io
import logging
from typing import List, Optional

import fitz  # PyMuPDF
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

log = logging.getLogger("docling-backend")
logging.basicConfig(level=logging.INFO)

app = FastAPI(title="Docling PDF Style Extractor", version="1.0.0")

# Allow the editor (any origin) to call us. Tighten in production if needed.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Lazy-load Docling so the container starts fast and works even if Docling
# weights aren't present yet (PyMuPDF still gives us font data).
_docling_converter = None


def get_docling():
    global _docling_converter
    if _docling_converter is None:
        try:
            from docling.document_converter import DocumentConverter
            _docling_converter = DocumentConverter()
            log.info("Docling converter ready")
        except Exception as e:  # noqa: BLE001
            log.warning("Docling unavailable, falling back to PyMuPDF only: %s", e)
            _docling_converter = False
    return _docling_converter or None


class Segment(BaseModel):
    text: str
    font_name: Optional[str] = None
    bold: bool = False
    italic: bool = False
    font_size: float = 0.0
    # PDF-space bbox (origin = top-left of the page, in PDF points)
    x0: float
    y0: float
    x1: float
    y1: float
    color: Optional[str] = None  # "#rrggbb"
    semantic: Optional[str] = None  # heading, emphasis, ...


class PageData(BaseModel):
    page: int  # 1-based
    width: float
    height: float
    segments: List[Segment]


class ExtractResponse(BaseModel):
    engine: str
    docling_used: bool
    pages: List[PageData]


def _color_to_hex(c: int) -> str:
    r = (c >> 16) & 0xFF
    g = (c >> 8) & 0xFF
    b = c & 0xFF
    return f"#{r:02x}{g:02x}{b:02x}"


def _extract_with_pymupdf(data: bytes) -> List[PageData]:
    """Extract per-span font / bold / italic / bbox using PyMuPDF.

    PyMuPDF span flags (subset):
      bit 1  (2)   = italic
      bit 4  (16)  = bold
    Font names also frequently include 'Bold' / 'Italic' / 'Oblique' tokens.
    """
    doc = fitz.open(stream=data, filetype="pdf")
    pages: List[PageData] = []
    try:
        for page_index in range(doc.page_count):
            page = doc.load_page(page_index)
            rect = page.rect
            raw = page.get_text("dict")
            segments: List[Segment] = []
            for block in raw.get("blocks", []):
                if block.get("type", 0) != 0:
                    continue  # not text
                for line in block.get("lines", []):
                    for span in line.get("spans", []):
                        text = span.get("text", "")
                        if not text or not text.strip():
                            continue
                        font_name = span.get("font", "") or ""
                        flags = int(span.get("flags", 0))
                        name_lower = font_name.lower()
                        bold = bool(flags & 16) or any(
                            tok in name_lower
                            for tok in (
                                "bold", "black", "heavy",
                                "semibold", "demibold", "extrabold",
                            )
                        )
                        italic = bool(flags & 2) or any(
                            tok in name_lower for tok in ("italic", "oblique")
                        )
                        bbox = span.get("bbox", [0, 0, 0, 0])
                        color_int = span.get("color", 0)
                        segments.append(Segment(
                            text=text,
                            font_name=font_name or None,
                            bold=bold,
                            italic=italic,
                            font_size=float(span.get("size", 0.0)),
                            x0=float(bbox[0]),
                            y0=float(bbox[1]),
                            x1=float(bbox[2]),
                            y1=float(bbox[3]),
                            color=_color_to_hex(int(color_int)) if isinstance(color_int, int) else None,
                        ))
            pages.append(PageData(
                page=page_index + 1,
                width=float(rect.width),
                height=float(rect.height),
                segments=segments,
            ))
    finally:
        doc.close()
    return pages


def _enrich_with_docling(data: bytes, pages: List[PageData]) -> bool:
    """Use Docling to add semantic labels (heading/emphasis) to spans by
    bbox overlap. Returns True if Docling ran successfully."""
    converter = get_docling()
    if converter is None:
        return False
    try:
        from docling.datamodel.base_models import DocumentStream
        stream = DocumentStream(name="input.pdf", stream=io.BytesIO(data))
        result = converter.convert(stream)
        doc = result.document
        # Map page -> list of (bbox, label)
        sem_by_page: dict[int, list[tuple[tuple[float, float, float, float], str]]] = {}
        for item in getattr(doc, "texts", []) or []:
            label = getattr(item, "label", None)
            if not label:
                continue
            for prov in getattr(item, "prov", []) or []:
                page_no = getattr(prov, "page_no", None)
                bbox = getattr(prov, "bbox", None)
                if page_no is None or bbox is None:
                    continue
                try:
                    coords = (float(bbox.l), float(bbox.t), float(bbox.r), float(bbox.b))
                except Exception:  # noqa: BLE001
                    continue
                sem_by_page.setdefault(int(page_no), []).append((coords, str(label)))
        for pd in pages:
            spans = sem_by_page.get(pd.page, [])
            if not spans:
                continue
            for seg in pd.segments:
                cx = (seg.x0 + seg.x1) / 2
                cy = (seg.y0 + seg.y1) / 2
                for (l, t, r, b), label in spans:
                    if l <= cx <= r and min(t, b) <= cy <= max(t, b):
                        seg.semantic = label
                        break
        return True
    except Exception as e:  # noqa: BLE001
        log.warning("Docling enrichment failed: %s", e)
        return False


@app.get("/health")
def health():
    return {"ok": True}


@app.post("/extract", response_model=ExtractResponse)
async def extract(file: UploadFile = File(...)):
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Expected a .pdf upload")
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty file")
    try:
        pages = _extract_with_pymupdf(data)
    except Exception as e:  # noqa: BLE001
        log.exception("PyMuPDF extraction failed")
        raise HTTPException(status_code=500, detail=f"Extraction failed: {e}")
    docling_used = _enrich_with_docling(data, pages)
    return ExtractResponse(
        engine="pymupdf+docling" if docling_used else "pymupdf",
        docling_used=docling_used,
        pages=pages,
    )