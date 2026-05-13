---
title: Docling PDF Style Extractor
emoji: 📄
colorFrom: indigo
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
---

# Docling PDF Style Extractor

FastAPI backend that extracts per-span style data (font, **bold**, *italic*,
size, color, bbox) from a PDF, optionally enriched with Docling semantic
labels (heading, emphasis…). Designed to be called by the Lovable PDF editor
so edited text keeps the original weight/style.

## Why both PyMuPDF and Docling?

- **PyMuPDF (fitz)** gives the low-level glyph metadata (font name + flags)
  that the editor needs to preserve weight/style. Docling alone does not
  expose raw font flags.
- **Docling** adds semantic structure (which spans are headings, captions,
  emphasis) and is included as enrichment.

If Docling weights aren't available yet, the endpoint still works using
PyMuPDF only and returns `docling_used: false`.

## Deploy on Hugging Face Spaces (free)

1. Go to <https://huggingface.co/new-space>.
2. Choose **Docker** as the SDK, give it any name, public visibility.
3. Upload these three files at the root of the Space:
   - `Dockerfile`
   - `requirements.txt`
   - `app.py`
   - (this `README.md` is optional — the YAML front-matter at the top
     configures the Space)
4. Wait for the Space to build (~5 min the first time).
5. Copy the public URL — it looks like
   `https://your-username-your-space.hf.space`.
6. In the editor: open the **Extração** card → choose **Docling** →
   paste the URL → click **Extrair com Docling**.

## Endpoints

### `POST /extract`

Multipart form upload: field name `file`, value = the PDF.

Response:

```json
{
  "engine": "pymupdf+docling",
  "docling_used": true,
  "pages": [
    {
      "page": 1,
      "width": 595.0,
      "height": 842.0,
      "segments": [
        {
          "text": "Hello",
          "font_name": "Helvetica-Bold",
          "bold": true,
          "italic": false,
          "font_size": 12.0,
          "x0": 72.0, "y0": 100.0, "x1": 110.0, "y1": 112.0,
          "color": "#111111",
          "semantic": "section_header"
        }
      ]
    }
  ]
}
```

`x0/y0/x1/y1` are in PDF points, **top-left origin**.

### `GET /health`

Returns `{"ok": true}`.

## Local run (optional)

```bash
pip install -r requirements.txt
uvicorn app:app --reload --port 7860
```

Then point the editor at `http://localhost:7860`.