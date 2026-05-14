import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { PDFDocument, StandardFonts, rgb, degrees, type PDFFont } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { Card } from "@/components/ui/card";
import {
  Upload,
  Type,
  PenLine,
  Trash2,
  Download,
  FileText,
  MousePointer2,
  ScanText,
  Loader2,
  Highlighter,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";

type PdfJsLib = typeof import("pdfjs-dist");
type PdfDocumentProxy = Awaited<ReturnType<PdfJsLib["getDocument"]>["promise"]>;

let pdfjsPromise: Promise<PdfJsLib> | null = null;

async function getPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const pdfjs = await import("pdfjs-dist");
      const PdfWorker = (await import("pdfjs-dist/build/pdf.worker.min.mjs?worker")).default;
      pdfjs.GlobalWorkerOptions.workerPort = new PdfWorker();
      return pdfjs;
    })();
  }
  return pdfjsPromise;
}

type Tool = "select" | "text" | "signature" | "mark";

function snippetKeyOf(t: { page: number; pdfX: number; pdfBaselineY: number; original: string }) {
  return `${t.page}:${Math.round(t.pdfX)}:${Math.round(t.pdfBaselineY)}:${(t.original || "").slice(0, 60)}`;
}

type TextAnnotation = {
  id: string;
  kind: "text";
  page: number;
  x: number; // px in render space
  y: number;
  text: string;
  fontSize: number;
  color: string;
};

type SignatureAnnotation = {
  id: string;
  kind: "signature";
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  dataUrl: string; // PNG
};

type Annotation = TextAnnotation | SignatureAnnotation;

type TextItem = {
  id: string;
  page: number;
  // canvas-space (render) for the overlay
  x: number;
  y: number;
  width: number;
  height: number;
  rotationDeg: number; // canvas-space rotation
  // pdf-space for export
  pdfX: number;
  pdfBaselineY: number;
  pdfWidth: number;
  pdfFontSize: number;
  pdfRotationDeg: number;
  fontName?: string;
  pdfjsFontId?: string;
  source: "native" | "ocr";
  original: string;
  current: string;
  confidence?: number;
  color?: string; // hex, sampled from the original render
};

type NativeTextRun = Omit<TextItem, "id" | "source" | "original" | "current"> & {
  text: string;
};

type MergeThresholds = {
  gapMul: number;
  gapMin: number;
  baselineMul: number;
  baselineMin: number;
  sizeMul: number;
  sizeMin: number;
};

const DEFAULT_MERGE_THRESHOLDS: MergeThresholds = {
  gapMul: 0.9,
  gapMin: 12,
  baselineMul: 0.2,
  baselineMin: 1.8,
  sizeMul: 0.08,
  sizeMin: 0.8,
};

type RunDebug = {
  text: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  pdfX: number;
  pdfBaselineY: number;
  pdfWidth: number;
  pdfFontSize: number;
  rotationDeg: number;
  pdfjsFontId?: string;
  fontName?: string;
};

type PageMergeLog = {
  page: number;
  rawCount: number;
  mergedCount: number;
  raw: RunDebug[];
  merged: RunDebug[];
  merges: Array<{ from: number; into: number; gap: number; baselineDelta: number; sizeDelta: number }>;
};

function runDebugFromNative(r: NativeTextRun): RunDebug {
  return {
    text: r.text,
    page: r.page,
    x: r.x,
    y: r.y,
    width: r.width,
    height: r.height,
    pdfX: r.pdfX,
    pdfBaselineY: r.pdfBaselineY,
    pdfWidth: r.pdfWidth,
    pdfFontSize: r.pdfFontSize,
    rotationDeg: r.rotationDeg,
    pdfjsFontId: r.pdfjsFontId,
    fontName: r.fontName,
  };
}

function recomputeNativeFromRaw(
  rawByPage: Record<number, NativeTextRun[]>,
  th: MergeThresholds,
): { items: TextItem[]; log: PageMergeLog[] } {
  const items: TextItem[] = [];
  const log: PageMergeLog[] = [];
  const pages = Object.keys(rawByPage)
    .map((k) => Number(k))
    .sort((a, b) => a - b);
  for (const page of pages) {
    const runs = rawByPage[page] || [];
    const merged: NativeTextRun[] = [];
    const merges: PageMergeLog["merges"] = [];
    runs.forEach((run, idx) => {
      const last = merged[merges.length > 0 ? merged.length - 1 : merged.length - 1];
      const top = merged[merged.length - 1];
      if (top && sameNativeRun(top, run, th)) {
        const gap = run.pdfX - (top.pdfX + top.pdfWidth);
        const baselineDelta = Math.abs(run.pdfBaselineY - top.pdfBaselineY);
        const sizeDelta = Math.abs(run.pdfFontSize - top.pdfFontSize);
        merges.push({ from: idx, into: merged.length - 1, gap, baselineDelta, sizeDelta });
        merged[merged.length - 1] = mergeNativeRun(top, run);
      } else {
        merged.push({ ...run });
      }
      void last;
    });
    for (const m of merged) {
      const { text, ...rest } = m;
      items.push({
        id: uid(),
        ...rest,
        source: "native",
        original: text,
        current: text,
      });
    }
    log.push({
      page,
      rawCount: runs.length,
      mergedCount: merged.length,
      raw: runs.map(runDebugFromNative),
      merged: merged.map(runDebugFromNative),
      merges,
    });
  }
  return { items, log };
}

type FontMeta = {
  bold: boolean;
  italic: boolean;
  name?: string;
  loadedName?: string;
  cssFamily?: string;
};

type OcrWord = {
  page: number;
  text: string;
  confidence: number;
  // OCR canvas-space bbox (at OCR_SCALE)
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  pageHeightPdf: number;
};

const RENDER_SCALE = 1.5;
const OCR_SCALE = RENDER_SCALE * 1.3;

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

function hexToRgb(hex: string) {
  const v = hex.replace("#", "");
  const n = parseInt(v.length === 3 ? v.split("").map((c) => c + c).join("") : v, 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

function pickStdFont(
  fontName?: string,
  flags?: { bold?: boolean; italic?: boolean },
): StandardFonts {
  const n = (fontName || "").toLowerCase();
  const isBold =
    flags?.bold ?? /bold|black|heavy|semibold|demibold|extrabold/.test(n);
  const isItalic = flags?.italic ?? /italic|oblique/.test(n);
  if (/times|serif|roman|georgia/.test(n)) {
    if (isBold && isItalic) return StandardFonts.TimesRomanBoldItalic;
    if (isBold) return StandardFonts.TimesRomanBold;
    if (isItalic) return StandardFonts.TimesRomanItalic;
    return StandardFonts.TimesRoman;
  }
  if (/mono|courier|consolas|menlo/.test(n)) {
    if (isBold && isItalic) return StandardFonts.CourierBoldOblique;
    if (isBold) return StandardFonts.CourierBold;
    if (isItalic) return StandardFonts.CourierOblique;
    return StandardFonts.Courier;
  }
  if (isBold && isItalic) return StandardFonts.HelveticaBoldOblique;
  if (isBold) return StandardFonts.HelveticaBold;
  if (isItalic) return StandardFonts.HelveticaOblique;
  return StandardFonts.Helvetica;
}

function safeFontFamilyId(id: string) {
  return `PdfOriginal_${id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

function stdFontCssFamily(font: StandardFonts) {
  const name = String(font);
  if (/Times/i.test(name)) return "'Times New Roman', Times, serif";
  if (/Courier/i.test(name)) return "'Courier New', Courier, monospace";
  return "Helvetica, Arial, sans-serif";
}

function getItemFontStyle(t: TextItem, meta?: FontMeta) {
  const inferred = pickStdFont(meta?.name || t.fontName, meta);
  const isBold = meta?.bold ?? /Bold/i.test(String(inferred));
  const isItalic = meta?.italic ?? /Italic|Oblique/i.test(String(inferred));
  const fallbackFamily = stdFontCssFamily(inferred);
  const fontFamily = meta?.cssFamily
    ? `"${meta.cssFamily}", ${fallbackFamily}`
    : fallbackFamily;
  return { fontFamily, isBold, isItalic, inferred };
}

function getTextBoxStyle(t: TextItem): CSSProperties {
  const hasRot = Math.abs(t.rotationDeg) > 0.5;
  return {
    position: "absolute",
    left: t.x,
    top: hasRot ? t.y + t.height : t.y,
    width: t.width,
    height: t.height,
    transform: hasRot ? `translateY(-100%) rotate(${t.rotationDeg}deg)` : undefined,
    transformOrigin: hasRot ? "0 100%" : "top left",
  };
}

function getWhiteoutStyle(t: TextItem, strong = false): CSSProperties {
  const hasRot = Math.abs(t.rotationDeg) > 0.5;
  const pad = computeWhiteoutPad(t, strong);
  return whiteoutStyleFromPad(t, pad, hasRot);
}

type WhiteoutPad = { padX: number; padTop: number; padBottom: number };

// Heuristic ascent/descent ratios used to size the whiteout when "auto
// coverage" is enabled. The pdf.js `height` field reports the cap-height of
// the glyph, so a real glyph box is taller (ascenders + descenders + stroke
// thickness for bold fonts).
function defaultPadMultiplier(strong: boolean) {
  return strong ? 1.8 : 1.4;
}

function computeWhiteoutPad(
  t: TextItem,
  strong = false,
  opts: { autoCoverage?: boolean; fontFactor?: number; isBold?: boolean } = {},
): WhiteoutPad {
  const k = defaultPadMultiplier(strong);
  const fontFactor = Math.max(0.1, opts.fontFactor ?? 1);
  const auto = opts.autoCoverage !== false;
  // Bold/heavy fonts overshoot more (thicker stems extend slightly above and
  // below the cap-height box). Mono/serif italics also benefit from extra
  // horizontal padding for swashes/ligatures.
  const boldBoost = opts.isBold ? 1.2 : 1;
  const baseX = auto ? 0.22 : 0.14;
  const baseTop = auto ? 0.55 : 0.22;
  const baseBottom = auto ? 0.45 : 0.32;
  const padX = Math.max(2, t.height * baseX * k * fontFactor * boldBoost);
  const padTop = Math.max(3, t.height * baseTop * k * fontFactor * boldBoost);
  const padBottom = Math.max(3, t.height * baseBottom * k * fontFactor * boldBoost);
  return { padX, padTop, padBottom };
}

function whiteoutStyleFromPad(
  t: TextItem,
  pad: WhiteoutPad,
  hasRot: boolean,
): CSSProperties {
  return {
    position: "absolute",
    left: t.x - pad.padX,
    top: hasRot ? t.y + t.height + pad.padBottom : t.y - pad.padTop,
    width: t.width + pad.padX * 2,
    height: t.height + pad.padTop + pad.padBottom,
    transform: hasRot ? `translateY(-100%) rotate(${t.rotationDeg}deg)` : undefined,
    transformOrigin: hasRot ? "0 100%" : "top left",
    background: "#fff",
    pointerEvents: "none",
  };
}

let _measureCtx: CanvasRenderingContext2D | null = null;
function measureTextWidth(
  text: string,
  fontPx: number,
  family = "Helvetica, Arial, sans-serif",
  bold = false,
  italic = false,
) {
  if (typeof document === "undefined") return text.length * fontPx * 0.55;
  if (!_measureCtx) _measureCtx = document.createElement("canvas").getContext("2d");
  if (!_measureCtx) return text.length * fontPx * 0.55;
  _measureCtx.font = `${italic ? "italic " : ""}${bold ? "700 " : "400 "}${fontPx}px ${family}`;
  return _measureCtx.measureText(text).width;
}

// Measure the full glyph bounding box of `text` rendered at `fontPx` with the
// given style. Uses Canvas `actualBoundingBox*` metrics, which describe the
// inked extent of the glyphs and let us detect when the whiteout box does not
// fully cover the rendered text.
function measureGlyphBox(
  text: string,
  fontPx: number,
  family = "Helvetica, Arial, sans-serif",
  bold = false,
  italic = false,
) {
  const empty = { width: 0, ascent: 0, descent: 0, height: 0 };
  if (typeof document === "undefined") return empty;
  if (!_measureCtx) _measureCtx = document.createElement("canvas").getContext("2d");
  if (!_measureCtx) return empty;
  _measureCtx.font = `${italic ? "italic " : ""}${bold ? "700 " : "400 "}${fontPx}px ${family}`;
  const m = _measureCtx.measureText(text || " ");
  const ascent = m.actualBoundingBoxAscent ?? fontPx * 0.8;
  const descent = m.actualBoundingBoxDescent ?? fontPx * 0.2;
  return {
    width: m.width,
    ascent,
    descent,
    height: ascent + descent,
  };
}

function getPreviewFitScale(t: TextItem, family?: string, bold?: boolean, italic?: boolean) {
  if (!t.current) return 1;
  const measured = measureTextWidth(t.current, t.height, family, bold, italic);
  if (measured <= 0 || measured <= t.width) return 1;
  return 1;
}

function hasOriginalStyle(t: TextItem, meta?: FontMeta, fontBytes?: Uint8Array) {
  if (t.source !== "native") return false;
  return !!meta?.cssFamily || !!fontBytes?.byteLength;
}

function sameNativeRun(
  a: NativeTextRun,
  b: NativeTextRun,
  th: MergeThresholds = DEFAULT_MERGE_THRESHOLDS,
) {
  const samePage = a.page === b.page;
  const sameFont = a.pdfjsFontId === b.pdfjsFontId;
  const sameRotation = Math.abs(a.pdfRotationDeg - b.pdfRotationDeg) < 0.5;
  const sameSize =
    Math.abs(a.pdfFontSize - b.pdfFontSize) <= Math.max(th.sizeMin, a.pdfFontSize * th.sizeMul);
  const sameBaseline =
    Math.abs(a.pdfBaselineY - b.pdfBaselineY) <= Math.max(th.baselineMin, a.pdfFontSize * th.baselineMul);
  const gap = b.pdfX - (a.pdfX + a.pdfWidth);
  const tightGap =
    gap <= Math.max(a.pdfFontSize * th.gapMul, th.gapMin) &&
    gap >= -Math.max(a.pdfFontSize * 0.25, 3);
  return samePage && sameFont && sameRotation && sameSize && sameBaseline && tightGap;
}

function mergeNativeRun(a: NativeTextRun, b: NativeTextRun): NativeTextRun {
  const gap = b.pdfX - (a.pdfX + a.pdfWidth);
  const needsSpace = gap > Math.max(1.5, a.pdfFontSize * 0.18) && !a.text.endsWith(" ") && !b.text.startsWith(" ");
  return {
    ...a,
    text: `${a.text}${needsSpace ? " " : ""}${b.text}`,
    width: Math.max(a.x + a.width, b.x + b.width) - Math.min(a.x, b.x),
    height: Math.max(a.height, b.height),
    y: Math.min(a.y, b.y),
    pdfWidth: Math.max(a.pdfX + a.pdfWidth, b.pdfX + b.pdfWidth) - Math.min(a.pdfX, b.pdfX),
    pdfFontSize: Math.max(a.pdfFontSize, b.pdfFontSize),
  };
}

function makeTextImage(
  text: string,
  fontSize: number,
  _maxWidth: number,
  fontFamily: string,
  bold: boolean,
  italic: boolean,
  color: string,
) {
  const scale = 4;
  const pad = Math.max(0.5, fontSize * 0.08);
  const drawFontSize = fontSize;
  const font = `${italic ? "italic " : ""}${bold ? "700 " : "400 "}${drawFontSize}px ${fontFamily}`;
  const measure = document.createElement("canvas").getContext("2d")!;
  measure.font = font;
  const metrics = measure.measureText(text);
  const measuredWidth = Math.max(1, metrics.width);
  const ascent = metrics.actualBoundingBoxAscent || drawFontSize * 0.85;
  const descent = metrics.actualBoundingBoxDescent || drawFontSize * 0.25;
  const width = Math.max(1, measuredWidth + pad * 2);
  const height = Math.max(1, ascent + descent + pad * 2);
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.scale(scale, scale);
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textBaseline = "alphabetic";
  ctx.translate(pad, pad + ascent);
  ctx.fillText(text, 0, 0);
  return { dataUrl: canvas.toDataURL("image/png"), width, height, baselineOffset: pad + ascent, leftPad: pad };
}

function buildOcrItem(
  id: string,
  page: number,
  text: string,
  confidence: number,
  ocrX: number,
  ocrY: number,
  ocrW: number,
  ocrH: number,
  pageHeightPdf: number,
  ocrToDisplay: number,
  ocrToPdf: number,
  edits: Record<string, string>,
): TextItem {
  const dispX = ocrX * ocrToDisplay;
  const dispY = ocrY * ocrToDisplay;
  const dispW = ocrW * ocrToDisplay;
  const dispH = ocrH * ocrToDisplay;
  const pdfX = ocrX * ocrToPdf;
  const pdfBaselineY = pageHeightPdf - (ocrY + ocrH) * ocrToPdf;
  const pdfWidth = ocrW * ocrToPdf;
  const pdfFontSize = ocrH * ocrToPdf * 0.9;
  return {
    id,
    page,
    x: dispX,
    y: dispY,
    width: dispW,
    height: dispH,
    rotationDeg: 0,
    pdfX,
    pdfBaselineY,
    pdfWidth,
    pdfFontSize,
    pdfRotationDeg: 0,
    source: "ocr",
    original: text,
    current: edits[id] ?? text,
    confidence,
  };
}

export default function PdfEditor() {
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [fileName, setFileName] = useState<string>("");
  const [pages, setPages] = useState<{ width: number; height: number }[]>([]);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [tool, setTool] = useState<Tool>("select");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [textSize, setTextSize] = useState(16);
  const [textColor, setTextColor] = useState("#111111");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [textItems, setTextItems] = useState<TextItem[]>([]);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [showEditLayer, setShowEditLayer] = useState(true);
  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrProgress, setOcrProgress] = useState(0);
  const [ocrWords, setOcrWords] = useState<OcrWord[]>([]);
  const [ocrMinConfidence, setOcrMinConfidence] = useState(60);
  const [groupOcrLines, setGroupOcrLines] = useState(true);
  const [ocrEdits, setOcrEdits] = useState<Record<string, string>>({});
  const [replaceMode, setReplaceMode] = useState(true);
  const [forceOriginalFont, setForceOriginalFont] = useState(true);
  const [mergeThresholds, setMergeThresholds] = useState<MergeThresholds>(DEFAULT_MERGE_THRESHOLDS);
  const [debugMerge, setDebugMerge] = useState(false);
  const [mergeLog, setMergeLog] = useState<PageMergeLog[]>([]);
  // Per-font correction for the preview font-size scale. pdf.js already
  // reports the em-box height (sqrt(t[2]²+t[3]²)) in `height`, so the
  // default is 1.0 — using 1.35 made edited text render ~35% larger than
  // the original glyph. Keyed by pdfjsFontId; "_default" applies to items
  // without a font id.
  const [previewFontScale, setPreviewFontScale] = useState<Record<string, number>>({});
  // Per-font multiplier for the auto-coverage whiteout padding. 1 = use the
  // computed pad as-is; >1 grows the box for fonts that overshoot.
  const [whiteoutFontFactor, setWhiteoutFontFactor] = useState<Record<string, number>>({});
  // When enabled, padX/padTop/padBottom of the whiteout are derived from
  // pdf.js metrics + per-font factor so the original glyph is always covered.
  const [autoCoverage, setAutoCoverage] = useState(true);
  // Visual verification overlay: highlight items whose whiteout is smaller
  // than the measured glyph bounding box.
  const [showCoverageCheck, setShowCoverageCheck] = useState(true);
  const rawPageRunsRef = useRef<Record<number, NativeTextRun[]>>({});
  // ---- Docling extraction mode ----
  type ExtractionMode = "pdfjs" | "docling";
  const [extractionMode, setExtractionMode] = useState<ExtractionMode>(() => {
    if (typeof window === "undefined") return "pdfjs";
    return (localStorage.getItem("pdfedit.extractionMode") as ExtractionMode) || "pdfjs";
  });
  const [doclingUrl, setDoclingUrl] = useState<string>(() => {
    if (typeof window === "undefined") return "";
    return localStorage.getItem("pdfedit.doclingUrl") || "";
  });
  const [doclingStatus, setDoclingStatus] = useState<
    "idle" | "loading" | "success" | "error"
  >("idle");
  const [doclingMessage, setDoclingMessage] = useState<string>("");
  useEffect(() => {
    try { localStorage.setItem("pdfedit.extractionMode", extractionMode); } catch { /* noop */ }
  }, [extractionMode]);
  useEffect(() => {
    try { localStorage.setItem("pdfedit.doclingUrl", doclingUrl); } catch { /* noop */ }
  }, [doclingUrl]);
  type ExportReport = {
    edited: number;
    customFontUsed: number;
    fallbackUsed: number;
    skipped: number;
    mismatches: Array<{
      page: number;
      original: string;
      current: string;
      expectedWidth: number;
      measuredWidth: number;
      ratio: number;
      rotation: number;
      usedFont: "original" | "fallback";
      bold?: boolean;
      italic?: boolean;
    }>;
    fallbackItems: Array<{
      page: number;
      text: string;
      fontName?: string;
      bold?: boolean;
      italic?: boolean;
      variant?: string;
    }>;
    boldMismatches: Array<{
      page: number;
      original: string;
      current: string;
      reason: string;
      rotation: number;
    }>;
  };
  const [exportReport, setExportReport] = useState<ExportReport | null>(null);

  // ----- PDF markings (persisted) -----
  const { user } = useAuth();
  const [documentId, setDocumentId] = useState<string | null>(null);
  const [markedKeys, setMarkedKeys] = useState<Set<string>>(new Set());

  const registerDocument = useCallback(
    async (name: string) => {
      if (!user) return;
      const { data, error } = await supabase
        .from("pdf_documents")
        .insert({ user_id: user.id, name })
        .select("id")
        .single();
      if (error) {
        console.error(error);
        return;
      }
      setDocumentId(data.id);
      setMarkedKeys(new Set());
    },
    [user],
  );

  const toggleMark = useCallback(
    async (t: TextItem) => {
      if (!user || !documentId) {
        toast.error("Carregue um PDF primeiro");
        return;
      }
      const key = snippetKeyOf(t);
      const isMarked = markedKeys.has(key);
      if (isMarked) {
        const next = new Set(markedKeys);
        next.delete(key);
        setMarkedKeys(next);
        const { error } = await supabase
          .from("pdf_markings")
          .delete()
          .eq("document_id", documentId)
          .eq("snippet_key", key);
        if (error) toast.error(error.message);
      } else {
        const next = new Set(markedKeys);
        next.add(key);
        setMarkedKeys(next);
        const { error } = await supabase.from("pdf_markings").insert({
          document_id: documentId,
          user_id: user.id,
          page: t.page,
          snippet_key: key,
          text: t.original,
        });
        if (error) toast.error(error.message);
      }
    },
    [user, documentId, markedKeys],
  );

  const runOcr = useCallback(async () => {
    const pdf = pdfDocRef.current;
    if (!pdf) return;
    setOcrRunning(true);
    setOcrProgress(0);
    try {
      const Tesseract = await import("tesseract.js");
      const worker = await Tesseract.createWorker(["por", "eng"], 1, {
        logger: (m: { status: string; progress: number }) => {
          if (m.status === "recognizing text") setOcrProgress(m.progress);
        },
      });
      const collected: OcrWord[] = [];
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const viewport = page.getViewport({ scale: OCR_SCALE }); // higher res for OCR
        const canvas = document.createElement("canvas");
        canvas.width = viewport.width;
        canvas.height = viewport.height;
        const ctx = canvas.getContext("2d")!;
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
        const { data } = await worker.recognize(canvas);
        const pageHeightPdf = page.getViewport({ scale: 1 }).height;
        const words = (data as { words?: Array<{ text: string; confidence?: number; bbox: { x0: number; y0: number; x1: number; y1: number } }> }).words || [];
        for (const w of words) {
          if (!w.text || !w.text.trim()) continue;
          collected.push({
            page: i,
            text: w.text,
            confidence: typeof w.confidence === "number" ? w.confidence : 100,
            x0: w.bbox.x0,
            y0: w.bbox.y0,
            x1: w.bbox.x1,
            y1: w.bbox.y1,
            pageHeightPdf,
          });
        }
      }
      await worker.terminate();
      setOcrWords(collected);
      setOcrEdits({});
      toast.success(`OCR concluído: ${collected.length} palavras detectadas`);
    } catch (err) {
      console.error(err);
      toast.error("Falha ao executar OCR");
    } finally {
      setOcrRunning(false);
      setOcrProgress(0);
    }
  }, []);

  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRefs = useRef<Map<number, HTMLCanvasElement>>(new Map());
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Signature pad
  const sigCanvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);
  const [sigOpen, setSigOpen] = useState(false);

  const pdfDocRef = useRef<PdfDocumentProxy | null>(null);
  const fontDataRef = useRef<Map<string, Uint8Array>>(new Map());
  const loadedFontFacesRef = useRef<Set<string>>(new Set());
  const [fontMeta, setFontMeta] = useState<Record<string, FontMeta>>({});

  const loadPdf = useCallback(async (bytes: Uint8Array) => {
    try {
      const pdfjsLib = await getPdfJs();
      // pdf.js mutates the buffer; pass a copy so our pristine bytes stay intact for export
      const pdf = await pdfjsLib.getDocument({ data: bytes.slice(0) }).promise;
      pdfDocRef.current = pdf;
      const dims: { width: number; height: number }[] = [];
      const rawByPage: Record<number, NativeTextRun[]> = {};
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const viewport = page.getViewport({ scale: RENDER_SCALE });
        dims.push({ width: viewport.width, height: viewport.height });
        const tc = await page.getTextContent();
        const pageRuns: NativeTextRun[] = [];
        for (const raw of tc.items as Array<{
          str: string;
          transform: number[];
          width: number;
          height: number;
          fontName?: string;
        }>) {
          if (!raw.str || !raw.str.trim()) continue;
          // canvas-space transform
          const t = pdfjsLib.Util.transform(viewport.transform, raw.transform);
          const fontH = Math.hypot(t[2], t[3]);
          const widthCanvas = raw.width * RENDER_SCALE;
          const x = t[4];
          const baselineY = t[5];
          const topY = baselineY - fontH;
          const rotationDeg = (Math.atan2(t[1], t[0]) * 180) / Math.PI;
          // pdf-space (unscaled)
          const tp = raw.transform;
          const pdfFontSize = Math.hypot(tp[2], tp[3]);
          const pdfRotationDeg = (Math.atan2(tp[1], tp[0]) * 180) / Math.PI;
          // pdf.js fontName lookup (font dict on page)
          const fontStyle = (
            (tc.styles as Record<string, { fontFamily?: string }>) || {}
          )[(raw as { fontName?: string }).fontName || ""];
          pageRuns.push({
            page: i,
            x,
            y: topY,
            width: widthCanvas,
            height: fontH,
            rotationDeg,
            pdfX: tp[4],
            pdfBaselineY: tp[5],
            pdfWidth: raw.width,
            pdfFontSize,
            pdfRotationDeg,
            fontName: fontStyle?.fontFamily,
            pdfjsFontId: (raw as { fontName?: string }).fontName,
            text: raw.str,
          });
        }
        pageRuns.sort((a, b) => a.pdfBaselineY - b.pdfBaselineY || a.pdfX - b.pdfX);
        rawByPage[i] = pageRuns;
      }
      rawPageRunsRef.current = rawByPage;
      const { items, log } = recomputeNativeFromRaw(rawByPage, mergeThresholds);
      setTextItems(items);
      setMergeLog(log);
      setPages(dims);
    } catch (err) {
      console.error("PDF load error:", err);
      toast.error("Não foi possível abrir este PDF");
    }
  }, [mergeThresholds]);

  // Render pages into canvases after they mount
  useEffect(() => {
    const pdf = pdfDocRef.current;
    if (!pdf || pages.length === 0) return;
    let cancelled = false;
    (async () => {
      for (let i = 1; i <= pdf.numPages; i++) {
        if (cancelled) return;
        const canvas = canvasRefs.current.get(i);
        if (!canvas) continue;
        try {
          const page = await pdf.getPage(i);
          const viewport = page.getViewport({ scale: RENDER_SCALE });
          canvas.width = viewport.width;
          canvas.height = viewport.height;
          const ctx = canvas.getContext("2d")!;
          await page.render({ canvasContext: ctx, viewport, canvas }).promise;
          // Sample original text color from the rendered canvas for each
          // native TextItem on this page. We scan the bbox and pick the
          // darkest non-near-white pixel — that's the glyph color.
          try {
            const colorUpdates: Record<string, string> = {};
            const w = canvas.width;
            const h = canvas.height;
            const items = textItems.filter((t) => t.page === i && t.source === "native" && !t.color);
            for (const it of items) {
              const x0 = Math.max(0, Math.floor(it.x));
              const y0 = Math.max(0, Math.floor(it.y));
              const x1 = Math.min(w, Math.ceil(it.x + it.width));
              const y1 = Math.min(h, Math.ceil(it.y + it.height));
              const bw = x1 - x0;
              const bh = y1 - y0;
              if (bw <= 1 || bh <= 1) continue;
              let img: ImageData;
              try {
                img = ctx.getImageData(x0, y0, bw, bh);
              } catch {
                continue;
              }
              const d = img.data;
              // accumulate the darkest colored pixel
              let bestLum = 256;
              let br = 0, bg = 0, bb = 0;
              let found = false;
              for (let p = 0; p < d.length; p += 4) {
                const a = d[p + 3];
                if (a < 128) continue;
                const r = d[p], g = d[p + 1], b = d[p + 2];
                // ignore near-white (page background)
                if (r > 240 && g > 240 && b > 240) continue;
                const lum = 0.299 * r + 0.587 * g + 0.114 * b;
                if (lum < bestLum) {
                  bestLum = lum; br = r; bg = g; bb = b; found = true;
                }
              }
              if (found) {
                const hex =
                  "#" +
                  [br, bg, bb]
                    .map((v) => v.toString(16).padStart(2, "0"))
                    .join("");
                colorUpdates[it.id] = hex;
              }
            }
            if (Object.keys(colorUpdates).length) {
              setTextItems((arr) =>
                arr.map((t) =>
                  colorUpdates[t.id] ? { ...t, color: colorUpdates[t.id] } : t,
                ),
              );
            }
          } catch {
            /* color sampling is best-effort */
          }
          // Capture embedded font bytes for faithful re-export of edited text.
          try {
            await page.getOperatorList();
            const ids = new Set<string>();
            for (const it of textItems) {
              if (it.page === i && it.pdfjsFontId) ids.add(it.pdfjsFontId);
            }
            const newMeta: Record<string, FontMeta> = {};
            for (const id of ids) {
              const commonObjs = (page as unknown as { commonObjs: { has(id: string): boolean; get(id: string): unknown } }).commonObjs;
              if (!commonObjs.has(id)) continue;
              const f = commonObjs.get(id) as {
                data?: Uint8Array;
                mimetype?: string;
                bold?: boolean;
                italic?: boolean;
                black?: boolean;
                name?: string;
                loadedName?: string;
              };
              let cssFamily = f?.loadedName;
              if (f?.data && f.data.byteLength > 0) {
                const bytes = new Uint8Array(f.data);
                if (!fontDataRef.current.has(id)) {
                  fontDataRef.current.set(id, bytes);
                }
                if (!cssFamily && typeof FontFace !== "undefined" && "fonts" in document) {
                  const loadedName = safeFontFamilyId(id);
                  cssFamily = loadedName;
                  if (!loadedFontFacesRef.current.has(loadedName)) {
                    try {
                      const face = new FontFace(loadedName, bytes, {
                        weight: f?.bold || f?.black ? "700" : "400",
                        style: f?.italic ? "italic" : "normal",
                      });
                      await face.load();
                      document.fonts.add(face);
                      loadedFontFacesRef.current.add(loadedName);
                    } catch {
                      cssFamily = undefined;
                    }
                  }
                }
              }
              const nm = (f?.name || "").toLowerCase();
              const bold =
                !!f?.bold ||
                !!f?.black ||
                /bold|black|heavy|semibold|demibold|extrabold/.test(nm);
              const italic =
                !!f?.italic || /italic|oblique/.test(nm);
              newMeta[id] = { bold, italic, name: f?.name, loadedName: cssFamily, cssFamily };
            }
            if (Object.keys(newMeta).length) {
              setFontMeta((prev) => ({ ...prev, ...newMeta }));
            }
          } catch {
            /* font extraction is best-effort */
          }
        } catch (err) {
          console.error(`Render page ${i} failed:`, err);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pages, textItems]);

  const handleFile = async (file: File) => {
    const buf = new Uint8Array(await file.arrayBuffer());
    setPdfBytes(buf);
    setFileName(file.name);
    setAnnotations([]);
    setSelectedId(null);
    setTextItems([]);
    setEditingItemId(null);
    setOcrWords([]);
    setOcrEdits({});
    setDoclingStatus("idle");
    setDoclingMessage("");
    await loadPdf(buf);
    void registerDocument(file.name);
    toast.success("PDF carregado");
    if (extractionMode === "docling" && doclingUrl.trim()) {
      // Run Docling automatically when configured
      setTimeout(() => { void runDoclingExtraction(buf); }, 0);
    }
  };

  // ---- Docling client ----
  type DoclingSegment = {
    text: string;
    font_name?: string | null;
    bold: boolean;
    italic: boolean;
    font_size: number;
    x0: number; y0: number; x1: number; y1: number;
    color?: string | null;
    semantic?: string | null;
  };
  type DoclingResponse = {
    engine: string;
    docling_used: boolean;
    pages: Array<{ page: number; width: number; height: number; segments: DoclingSegment[] }>;
  };

  const normalizeText = (s: string) =>
    s.replace(/\s+/g, " ").trim().toLowerCase();

  const runDoclingExtraction = useCallback(
    async (bytesArg?: Uint8Array) => {
      const url = doclingUrl.trim().replace(/\/+$/, "");
      if (!url) {
        toast.error("Configure a URL do backend Docling");
        return;
      }
      const bytes = bytesArg ?? pdfBytes;
      if (!bytes) {
        toast.error("Carregue um PDF primeiro");
        return;
      }
      setDoclingStatus("loading");
      setDoclingMessage("Enviando PDF para o Docling…");
      try {
        const fd = new FormData();
        const ab = bytes.slice().buffer as ArrayBuffer;
        fd.append("file", new Blob([ab], { type: "application/pdf" }), fileName || "input.pdf");
        const res = await fetch(`${url}/extract`, { method: "POST", body: fd });
        if (!res.ok) {
          const txt = await res.text().catch(() => "");
          throw new Error(`HTTP ${res.status} ${res.statusText} ${txt.slice(0, 200)}`);
        }
        const data = (await res.json()) as DoclingResponse;

        // Merge Docling style data into existing TextItems by matching
        // page + text equality + nearest bbox center (PDF space, top-left origin).
        let matched = 0;
        let bolds = 0;
        let italics = 0;
        const newMeta: Record<string, FontMeta> = {};
        setTextItems((items) => {
          // index items per page for fast lookup
          const byPage = new Map<number, TextItem[]>();
          for (const it of items) {
            const arr = byPage.get(it.page) ?? [];
            arr.push(it);
            byPage.set(it.page, arr);
          }
          const next = items.map((it) => ({ ...it }));
          const used = new Set<string>();
          let segIdx = 0;
          for (const pg of data.pages) {
            const pageDims = pages[pg.page - 1];
            const pageHeightPdf =
              pageDims && pdfDocRef.current ? undefined : undefined;
            const candidates = byPage.get(pg.page) ?? [];
            for (const seg of pg.segments) {
              segIdx += 1;
              const target = normalizeText(seg.text);
              if (!target) continue;
              // Docling y is top-left; pdf-lib/pdf.js baselineY is bottom-left.
              // We compare by center using a y conversion done per item.
              const segCx = (seg.x0 + seg.x1) / 2;
              const segCy = (seg.y0 + seg.y1) / 2;
              let best: { idx: number; score: number } | null = null;
              for (let i = 0; i < candidates.length; i++) {
                const cand = candidates[i];
                if (used.has(cand.id)) continue;
                const candText = normalizeText(cand.original);
                if (!candText) continue;
                const textOk =
                  candText === target ||
                  candText.includes(target) ||
                  target.includes(candText);
                if (!textOk) continue;
                // bbox proximity in PDF space (top-left origin for Docling)
                const candCx = cand.pdfX + cand.pdfWidth / 2;
                // Convert pdf.js bottom-left baseline to top-origin center.
                // We don't have page height here reliably per item; use a
                // proxy: compare absolute |cy - candCyTop| if possible.
                // Fallback: only use x distance + size diff.
                const sizeDiff = Math.abs(cand.pdfFontSize - seg.font_size);
                const xDist = Math.abs(candCx - segCx);
                const score = xDist + sizeDiff * 4;
                if (!best || score < best.score) best = { idx: i, score };
                void segCy;
                void pageHeightPdf;
              }
              if (best) {
                const cand = candidates[best.idx];
                used.add(cand.id);
                const ni = next.findIndex((n) => n.id === cand.id);
                if (ni >= 0) {
                  const synthId = `docling::${segIdx}`;
                  const styleId = next[ni].pdfjsFontId || synthId;
                  next[ni].pdfjsFontId = styleId;
                  if (seg.font_name) next[ni].fontName = seg.font_name;
                  newMeta[styleId] = {
                    ...(fontMeta[styleId] ?? {}),
                    bold: !!seg.bold,
                    italic: !!seg.italic,
                    name: seg.font_name || undefined,
                  };
                  matched += 1;
                  if (seg.bold) bolds += 1;
                  if (seg.italic) italics += 1;
                }
              }
            }
          }
          return next;
        });
        if (Object.keys(newMeta).length) {
          setFontMeta((prev) => ({ ...prev, ...newMeta }));
        }
        setDoclingStatus("success");
        setDoclingMessage(
          `Docling: ${matched} trecho(s) enriquecido(s) · ${bolds} negrito · ${italics} itálico${
            data.docling_used ? " · semântica ativa" : " · sem modelo semântico"
          }`,
        );
        toast.success(`Docling: ${matched} trecho(s) com estilo extraído`);
      } catch (err) {
        console.error("Docling extraction failed:", err);
        setDoclingStatus("error");
        const msg = err instanceof Error ? err.message : String(err);
        setDoclingMessage(`Falha: ${msg}`);
        toast.error("Falha ao chamar Docling — veja o card de extração");
      }
    },
    [doclingUrl, pdfBytes, fileName, pages, fontMeta],
  );

  const onPageClick = (e: React.MouseEvent<HTMLDivElement>, pageIndex: number) => {
    if (tool === "select") return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (tool === "text") {
      const id = uid();
      const ann: TextAnnotation = {
        id,
        kind: "text",
        page: pageIndex + 1,
        x,
        y,
        text: "Texto",
        fontSize: textSize,
        color: textColor,
      };
      setAnnotations((a) => [...a, ann]);
      setSelectedId(id);
      setEditingId(id);
      setTool("select");
    }
  };

  const startDrag = (e: React.PointerEvent, id: string) => {
    e.stopPropagation();
    setSelectedId(id);
    const target = e.currentTarget as HTMLDivElement;
    target.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startY = e.clientY;
    const ann = annotations.find((a) => a.id === id);
    if (!ann) return;
    const origX = ann.x;
    const origY = ann.y;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      setAnnotations((arr) =>
        arr.map((a) => (a.id === id ? { ...a, x: origX + dx, y: origY + dy } : a))
      );
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const deleteSelected = useCallback(() => {
    if (!selectedId) return;
    setAnnotations((a) => a.filter((x) => x.id !== selectedId));
    setSelectedId(null);
  }, [selectedId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === "Delete" || e.key === "Backspace") && selectedId && !editingId) {
        deleteSelected();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedId, editingId, deleteSelected]);

  // Derive OCR text items from raw words, applying confidence filter and optional line grouping.
  const ocrItems: TextItem[] = (() => {
    const ocrToDisplay = RENDER_SCALE / OCR_SCALE;
    const ocrToPdf = 1 / OCR_SCALE;
    const filtered = ocrWords.filter((w) => w.confidence >= ocrMinConfidence);
    const out: TextItem[] = [];
    const byPage = new Map<number, OcrWord[]>();
    for (const w of filtered) {
      const arr = byPage.get(w.page) || [];
      arr.push(w);
      byPage.set(w.page, arr);
    }
    for (const [pageNum, words] of byPage) {
      if (!groupOcrLines) {
        for (const w of words) {
          const id = `ocr-w-${pageNum}-${Math.round(w.x0)}-${Math.round(w.y0)}`;
          const bw = w.x1 - w.x0;
          const bh = w.y1 - w.y0;
          out.push(buildOcrItem(id, pageNum, w.text, w.confidence, w.x0, w.y0, bw, bh, w.pageHeightPdf, ocrToDisplay, ocrToPdf, ocrEdits));
        }
        continue;
      }
      // Group into lines
      const sorted = [...words].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
      const avgH = sorted.reduce((s, w) => s + (w.y1 - w.y0), 0) / Math.max(1, sorted.length);
      const tol = avgH * 0.5;
      type Line = { words: OcrWord[]; midY: number };
      const lines: Line[] = [];
      for (const w of sorted) {
        const mid = (w.y0 + w.y1) / 2;
        const line = lines.find((l) => Math.abs(l.midY - mid) <= tol);
        if (line) {
          line.words.push(w);
          line.midY = (line.midY * (line.words.length - 1) + mid) / line.words.length;
        } else {
          lines.push({ words: [w], midY: mid });
        }
      }
      for (const line of lines) {
        const ws = line.words.sort((a, b) => a.x0 - b.x0);
        const x0 = Math.min(...ws.map((w) => w.x0));
        const y0 = Math.min(...ws.map((w) => w.y0));
        const x1 = Math.max(...ws.map((w) => w.x1));
        const y1 = Math.max(...ws.map((w) => w.y1));
        const text = ws.map((w) => w.text).join(" ");
        const conf = ws.reduce((s, w) => s + w.confidence, 0) / ws.length;
        const id = `ocr-l-${pageNum}-${Math.round(y0)}-${Math.round(x0)}`;
        out.push(buildOcrItem(id, pageNum, text, conf, x0, y0, x1 - x0, y1 - y0, ws[0].pageHeightPdf, ocrToDisplay, ocrToPdf, ocrEdits));
      }
    }
    return out;
  })();

  const allTextItems: TextItem[] = [...textItems, ...ocrItems];

  // Pre-export preview: classify each edited item by how it will be handled.
  const editedItems = allTextItems.filter((t) => t.current !== t.original);
  const exportPlan = (() => {
    const willUseOriginal: TextItem[] = [];
    const willFallback: TextItem[] = [];
    for (const it of editedItems) {
      const meta = it.pdfjsFontId ? fontMeta[it.pdfjsFontId] : undefined;
      const fontBytes = it.pdfjsFontId ? fontDataRef.current.get(it.pdfjsFontId) : undefined;
      if (hasOriginalStyle(it, meta, fontBytes)) {
        willUseOriginal.push(it);
      } else {
        willFallback.push(it);
      }
    }
    return { willUseOriginal, willFallback };
  })();

  // Signature pad handlers
  const sigStart = (e: React.PointerEvent<HTMLCanvasElement>) => {
    drawingRef.current = true;
    const canvas = sigCanvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const ctx = canvas.getContext("2d")!;
    ctx.beginPath();
    ctx.moveTo(e.clientX - rect.left, e.clientY - rect.top);
    ctx.lineWidth = 2.5;
    ctx.lineCap = "round";
    ctx.strokeStyle = "#0a0a0a";
  };
  const sigMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const canvas = sigCanvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const ctx = canvas.getContext("2d")!;
    ctx.lineTo(e.clientX - rect.left, e.clientY - rect.top);
    ctx.stroke();
  };
  const sigEnd = () => {
    drawingRef.current = false;
  };
  const sigClear = () => {
    const c = sigCanvasRef.current!;
    c.getContext("2d")!.clearRect(0, 0, c.width, c.height);
  };
  const sigApply = () => {
    const c = sigCanvasRef.current!;
    // crop to content
    const ctx = c.getContext("2d")!;
    const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
    let minX = width, minY = height, maxX = 0, maxY = 0, found = false;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (data[(y * width + x) * 4 + 3] > 0) {
          found = true;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (!found) {
      toast.error("Desenhe sua assinatura primeiro");
      return;
    }
    const cw = maxX - minX + 4;
    const ch = maxY - minY + 4;
    const tmp = document.createElement("canvas");
    tmp.width = cw;
    tmp.height = ch;
    tmp.getContext("2d")!.drawImage(c, minX - 2, minY - 2, cw, ch, 0, 0, cw, ch);
    const dataUrl = tmp.toDataURL("image/png");
    const id = uid();
    const ann: SignatureAnnotation = {
      id,
      kind: "signature",
      page: 1,
      x: 60,
      y: 60,
      width: Math.min(220, cw),
      height: Math.min(220, cw) * (ch / cw),
      dataUrl,
    };
    setAnnotations((a) => [...a, ann]);
    setSelectedId(id);
    setSigOpen(false);
    sigClear();
    toast.success("Assinatura adicionada — arraste para posicionar");
  };

  const exportPdf = async () => {
    if (!pdfBytes) return;
    try {
      const doc = await PDFDocument.load(pdfBytes);
      doc.registerFontkit(fontkit);
      const helv = await doc.embedFont(StandardFonts.Helvetica);
      const fontCache = new Map<StandardFonts, PDFFont>();
      fontCache.set(StandardFonts.Helvetica, helv);
      const getFont = async (name: StandardFonts) => {
        let f = fontCache.get(name);
        if (!f) {
          f = await doc.embedFont(name);
          fontCache.set(name, f);
        }
        return f;
      };
      const customFontCache = new Map<string, PDFFont | null>();
      const getCustomFont = async (id?: string): Promise<PDFFont | null> => {
        if (!id) return null;
        if (customFontCache.has(id)) return customFontCache.get(id) ?? null;
        const bytes = fontDataRef.current.get(id);
        if (!bytes || bytes.byteLength === 0) {
          customFontCache.set(id, null);
          return null;
        }
        try {
          const f = await doc.embedFont(bytes, { subset: true });
          customFontCache.set(id, f);
          return f;
        } catch {
          customFontCache.set(id, null);
          return null;
        }
      };
      const docPages = doc.getPages();
      const report: ExportReport = {
        edited: 0,
        customFontUsed: 0,
        fallbackUsed: 0,
        skipped: 0,
        mismatches: [],
        fallbackItems: [],
        boldMismatches: [],
      };

      // 1. Apply edited existing text: whiteout + redraw (rotation-aware)
      for (const it of allTextItems) {
        if (it.current === it.original) continue;
        report.edited++;
        const page = docPages[it.page - 1];
        if (!page) continue;
        const meta = it.pdfjsFontId ? fontMeta[it.pdfjsFontId] : undefined;
        const isBold = !!meta?.bold;
        const isItalic = !!meta?.italic;
        const angle = it.pdfRotationDeg;
        const fontBytes = it.pdfjsFontId ? fontDataRef.current.get(it.pdfjsFontId) : undefined;
        if (forceOriginalFont && !hasOriginalStyle(it, meta, fontBytes)) {
          report.skipped++;
          report.fallbackItems.push({
            page: it.page,
            text: it.original,
            fontName: it.fontName,
            bold: isBold,
            italic: isItalic,
          });
          continue;
        }
        const customFont = forceOriginalFont ? await getCustomFont(it.pdfjsFontId) : null;
        let font: PDFFont;
        let usedFont: "original" | "fallback";
        if (customFont) {
          font = customFont;
          usedFont = "original";
          report.customFontUsed++;
        } else if (forceOriginalFont && meta?.cssFamily && typeof document !== "undefined") {
          const rad = (angle * Math.PI) / 180;
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          const ascent = it.pdfFontSize * 0.85;
          const descent = it.pdfFontSize * 0.32;
          const k = replaceMode ? 1.6 : 1;
          const padAlong = Math.max(0.8, it.pdfFontSize * 0.16 * k);
          const padTop = Math.max(0.8, it.pdfFontSize * 0.18 * k);
          const padBottom = Math.max(0.8, it.pdfFontSize * 0.12 * k);
          const localX = -padAlong;
          const localY = -(descent + padBottom);
          page.drawRectangle({
            x: it.pdfX + localX * cos - localY * sin,
            y: it.pdfBaselineY + localX * sin + localY * cos,
            width: it.pdfWidth + padAlong * 2,
            height: ascent + descent + padTop + padBottom,
            color: rgb(1, 1, 1),
            borderWidth: 0,
            rotate: degrees(angle),
          });
          const drawColor = it.color || "#000000";
          const { fontFamily, isBold: previewBold, isItalic: previewItalic } = getItemFontStyle(it, meta);
          const raster = makeTextImage(
            it.current,
            it.pdfFontSize,
            it.pdfWidth,
            fontFamily,
            previewBold,
            previewItalic,
            drawColor,
          );
          const png = await doc.embedPng(raster.dataUrl);
          page.drawImage(png, {
            x: it.pdfX - raster.leftPad,
            y: it.pdfBaselineY - (raster.height - raster.baselineOffset),
            width: raster.width,
            height: raster.height,
            rotate: degrees(angle),
          });
          report.customFontUsed++;
          continue;
        } else {
          const variant = pickStdFont(it.fontName, meta);
          font = await getFont(variant);
          usedFont = "fallback";
          report.fallbackUsed++;
          report.fallbackItems.push({
            page: it.page,
            text: it.original,
            fontName: it.fontName,
            bold: isBold,
            italic: isItalic,
            variant,
          });
        }
        const rad = (angle * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const ascent = it.pdfFontSize * 0.85;
        const descent = it.pdfFontSize * 0.32;
        const k = replaceMode ? 1.6 : 1;
        const padAlong = Math.max(0.8, it.pdfFontSize * 0.16 * k);
        const padTop = Math.max(0.8, it.pdfFontSize * 0.18 * k);
        const padBottom = Math.max(0.8, it.pdfFontSize * 0.12 * k);
        const w = it.pdfWidth + padAlong * 2;
        const h = ascent + descent + padTop + padBottom;
        const localX = -padAlong;
        const localY = -(descent + padBottom);
        const ox = it.pdfX + localX * cos - localY * sin;
        const oy = it.pdfBaselineY + localX * sin + localY * cos;
        page.drawRectangle({
          x: ox,
          y: oy,
          width: w,
          height: h,
          color: rgb(1, 1, 1),
          borderWidth: 0,
          rotate: degrees(angle),
        });
        // Draw replacement text with the same font size/style as the original.
        const drawSize = it.pdfFontSize;
        if (!it.current) continue;
        // Verify metrics: same font size as original and width within tolerance
        const finalMeasured = font.widthOfTextAtSize(it.current, drawSize);
        const expected =
          (it.pdfWidth * it.current.length) / Math.max(1, it.original.length);
        const ratio = finalMeasured / Math.max(1, expected);
        const widthTol = isBold ? 0.1 : 0.18;
        const sizeTol = isBold ? 0.3 : 0.5;
        if (Math.abs(ratio - 1) > widthTol || Math.abs(drawSize - it.pdfFontSize) > sizeTol) {
          report.mismatches.push({
            page: it.page,
            original: it.original,
            current: it.current,
            expectedWidth: expected,
            measuredWidth: finalMeasured,
            ratio,
            rotation: angle,
            usedFont,
            bold: isBold,
            italic: isItalic,
          });
        }
        if (isBold) {
          const reasons: string[] = [];
          if (Math.abs(ratio - 1) > 0.1)
            reasons.push(`largura ${(ratio * 100).toFixed(0)}%`);
          if (Math.abs(drawSize - it.pdfFontSize) > 0.3)
            reasons.push(
              `altura ${drawSize.toFixed(1)}/${it.pdfFontSize.toFixed(1)}pt`,
            );
          if (Math.abs(angle - it.pdfRotationDeg) > 0.5)
            reasons.push(
              `rotação ${angle.toFixed(1)}/${it.pdfRotationDeg.toFixed(1)}°`,
            );
          if (usedFont === "fallback")
            reasons.push("fonte substituta");
          if (reasons.length) {
            report.boldMismatches.push({
              page: it.page,
              original: it.original,
              current: it.current,
              reason: reasons.join(" · "),
              rotation: angle,
            });
          }
        }
        const drawColor = it.color ? hexToRgb(it.color) : { r: 0, g: 0, b: 0 };
        page.drawText(it.current, {
          x: it.pdfX,
          y: it.pdfBaselineY,
          size: drawSize,
          font,
          color: rgb(drawColor.r, drawColor.g, drawColor.b),
          rotate: degrees(angle),
        });
      }

      // 2. Overlay annotations (new text + signatures)
      for (const ann of annotations) {
        const page = docPages[ann.page - 1];
        if (!page) continue;
        const { width: pw, height: ph } = page.getSize();
        const rendered = pages[ann.page - 1];
        const sx = pw / rendered.width;
        const sy = ph / rendered.height;

        if (ann.kind === "text") {
          const fontSize = ann.fontSize * sx;
          const c = hexToRgb(ann.color);
          // y in pdf-lib is from bottom; ann.y is top of text box in render space
          page.drawText(ann.text, {
            x: ann.x * sx,
            y: ph - ann.y * sy - fontSize,
            size: fontSize,
            font: helv,
            color: rgb(c.r, c.g, c.b),
          });
        } else {
          const png = await doc.embedPng(ann.dataUrl);
          page.drawImage(png, {
            x: ann.x * sx,
            y: ph - (ann.y + ann.height) * sy,
            width: ann.width * sx,
            height: ann.height * sy,
          });
        }
      }

      const out = await doc.save();
      const blob = new Blob([out as BlobPart], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName.replace(/\.pdf$/i, "") + "-editado.pdf";
      a.click();
      URL.revokeObjectURL(url);
      setExportReport(report);
      if (report.mismatches.length === 0 && report.fallbackUsed === 0 && report.skipped === 0) {
        toast.success("PDF exportado · métricas verificadas");
      } else if (report.mismatches.length > 0) {
        toast.warning(
          `PDF exportado · ${report.mismatches.length} divergência(s) de métrica detectada(s)`,
        );
      } else {
        toast.success("PDF exportado");
      }
    } catch (err) {
      console.error(err);
      toast.error("Falha ao exportar PDF");
    }
  };

  return (
    <div className="min-h-screen bg-muted/30 flex flex-col">
      {/* Header */}
      <header className="border-b bg-background/80 backdrop-blur sticky top-0 z-20">
        <div className="max-w-[1400px] mx-auto px-6 py-3 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <FileText className="size-5 text-primary" />
            <h1 className="text-base font-semibold">Editor de PDF</h1>
            {fileName && (
              <span className="text-sm text-muted-foreground ml-2 truncate max-w-[300px]">
                · {fileName}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept="application/pdf"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleFile(f);
              }}
            />
            <Button variant="outline" size="sm" onClick={() => fileInputRef.current?.click()}>
              <Upload className="size-4 mr-1.5" /> Abrir PDF
            </Button>
            <Button size="sm" onClick={exportPdf} disabled={!pdfBytes}>
              <Download className="size-4 mr-1.5" /> Baixar
            </Button>
          </div>
        </div>
      </header>

      <div className="flex-1 flex max-w-[1400px] w-full mx-auto px-6 py-6 gap-6">
        {/* Sidebar */}
        <aside className="w-64 shrink-0 space-y-4">
          <Card className="p-3">
            <Label className="text-xs uppercase tracking-wide text-muted-foreground">
              Ferramentas
            </Label>
            <div className="grid grid-cols-3 gap-1.5 mt-2">
              <Button
                variant={tool === "select" ? "default" : "outline"}
                size="sm"
                onClick={() => setTool("select")}
                className="flex-col h-auto py-2 gap-1"
              >
                <MousePointer2 className="size-4" />
                <span className="text-[10px]">Mover</span>
              </Button>
              <Button
                variant={tool === "text" ? "default" : "outline"}
                size="sm"
                onClick={() => setTool("text")}
                className="flex-col h-auto py-2 gap-1"
                disabled={!pdfBytes}
              >
                <Type className="size-4" />
                <span className="text-[10px]">Texto</span>
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setSigOpen(true)}
                className="flex-col h-auto py-2 gap-1"
                disabled={!pdfBytes}
              >
                <PenLine className="size-4" />
                <span className="text-[10px]">Assinar</span>
              </Button>
              <Button
                variant={tool === "mark" ? "default" : "outline"}
                size="sm"
                onClick={() => setTool(tool === "mark" ? "select" : "mark")}
                className="flex-col h-auto py-2 gap-1"
                disabled={!pdfBytes}
              >
                <Highlighter className="size-4" />
                <span className="text-[10px]">Marcar</span>
              </Button>
            </div>
            {tool === "mark" && (
              <p className="mt-2 text-[11px] text-muted-foreground">
                Clique em um trecho de texto do PDF para marcar/desmarcar.
              </p>
            )}
          </Card>

          {/* Controles de tamanho/cor removidos: edição preserva exatamente o estilo original do PDF. */}

          {selectedId && (
            <Card className="p-3">
              <Button
                variant="destructive"
                size="sm"
                className="w-full"
                onClick={deleteSelected}
              >
                <Trash2 className="size-4 mr-1.5" /> Excluir seleção
              </Button>
            </Card>
          )}

          <p className="text-[11px] text-muted-foreground leading-relaxed px-1">
            Clique em qualquer texto do PDF para editá-lo (cobre o original e redesenha).
            Use "Texto" para inserir texto novo. Tudo no navegador — nada é enviado.
          </p>

          <Card className="p-3 space-y-2">
            <Label className="text-xs uppercase tracking-wide text-muted-foreground">
              Modo de extração
            </Label>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setExtractionMode("pdfjs")}
                className={`flex-1 text-xs px-2 py-1.5 rounded border ${
                  extractionMode === "pdfjs"
                    ? "bg-primary text-primary-foreground border-primary"
                    : "bg-background border-border"
                }`}
              >
                pdf.js (no navegador)
              </button>
              <button
                type="button"
                onClick={() => setExtractionMode("docling")}
                className={`flex-1 text-xs px-2 py-1.5 rounded border ${
                  extractionMode === "docling"
                    ? "bg-primary text-primary-foreground border-primary"
                    : "bg-background border-border"
                }`}
              >
                Docling (backend Python)
              </button>
            </div>
            {extractionMode === "docling" && (
              <>
                <div className="space-y-1">
                  <Label className="text-[11px] text-muted-foreground">
                    URL do backend Docling
                  </Label>
                  <input
                    type="url"
                    placeholder="https://your-space.hf.space"
                    value={doclingUrl}
                    onChange={(e) => setDoclingUrl(e.target.value)}
                    className="w-full text-xs px-2 py-1.5 rounded border border-border bg-background"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => void runDoclingExtraction()}
                  disabled={doclingStatus === "loading" || !pdfBytes}
                  className="w-full text-xs px-2 py-1.5 rounded bg-primary text-primary-foreground disabled:opacity-50"
                >
                  {doclingStatus === "loading" ? "Extraindo…" : "Extrair com Docling"}
                </button>
                {doclingMessage && (
                  <p
                    className={`text-[11px] leading-relaxed ${
                      doclingStatus === "error"
                        ? "text-destructive"
                        : doclingStatus === "success"
                          ? "text-emerald-600"
                          : "text-muted-foreground"
                    }`}
                  >
                    {doclingMessage}
                  </p>
                )}
                <p className="text-[10px] text-muted-foreground leading-relaxed">
                  Docling extrai fonte, negrito e itálico reais por span e os
                  aplica antes do download. Veja <code>docling-backend/</code> no
                  projeto para o código pronto para Hugging Face Spaces.
                </p>
              </>
            )}
          </Card>

          {(textItems.length > 0 || ocrItems.length > 0) && (
            <Card className="p-3 space-y-2">
              <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                Texto detectado
              </Label>
              <p className="text-[11px] text-muted-foreground">
                {textItems.length} nativos · {ocrItems.length} OCR ·{" "}
                {allTextItems.filter((t) => t.current !== t.original).length} editado(s)
              </p>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs">Mostrar áreas</span>
                <input
                  type="checkbox"
                  checked={showEditLayer}
                  onChange={(e) => setShowEditLayer(e.target.checked)}
                  className="size-4"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs" title="Cobre o glyph original com mais folga e respeita rotação/escala no preview e na exportação.">
                  Modo substituir glyph
                </span>
                <input
                  type="checkbox"
                  checked={replaceMode}
                  onChange={(e) => setReplaceMode(e.target.checked)}
                  className="size-4"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span
                  className="text-xs"
                  title="Bloqueia cor, fonte, negrito e itálico originais; somente o texto digitado muda no preview e no export."
                >
                  Bloquear estilo original
                </span>
                <input
                  type="checkbox"
                  checked={forceOriginalFont}
                  onChange={(e) => setForceOriginalFont(e.target.checked)}
                  className="size-4"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span
                  className="text-xs"
                  title="Mostra no preview o id da fonte pdf.js, tamanho e baseline de cada trecho agrupado."
                >
                  Debug agrupamento
                </span>
                <input
                  type="checkbox"
                  checked={debugMerge}
                  onChange={(e) => setDebugMerge(e.target.checked)}
                  className="size-4"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span
                  className="text-xs"
                  title="Calcula padX/padTop/padBottom do whiteout a partir das métricas do pdf.js + fator por fonte para sempre cobrir o texto original."
                >
                  Cobertura automática
                </span>
                <input
                  type="checkbox"
                  checked={autoCoverage}
                  onChange={(e) => setAutoCoverage(e.target.checked)}
                  className="size-4"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span
                  className="text-xs"
                  title="Destaca em vermelho os trechos onde o whiteout é menor que o glyph medido."
                >
                  Verificar cobertura
                </span>
                <input
                  type="checkbox"
                  checked={showCoverageCheck}
                  onChange={(e) => setShowCoverageCheck(e.target.checked)}
                  className="size-4"
                />
              </div>
            </Card>
          )}

          {textItems.length > 0 && (
            <Card className="p-3 space-y-3">
              <div className="flex items-center justify-between">
                <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                  Limiares de agrupamento
                </Label>
                <button
                  type="button"
                  className="text-[10px] underline text-muted-foreground"
                  onClick={() => setMergeThresholds(DEFAULT_MERGE_THRESHOLDS)}
                  title="Restaurar valores padrão"
                >
                  reset
                </button>
              </div>
              {([
                ["gapMul", "Gap × fontSize", 0, 2, 0.05],
                ["gapMin", "Gap mínimo (pt)", 0, 40, 1],
                ["baselineMul", "Baseline × fontSize", 0, 1, 0.02],
                ["baselineMin", "Baseline mínimo (pt)", 0, 10, 0.1],
                ["sizeMul", "Tamanho × fontSize", 0, 0.5, 0.01],
                ["sizeMin", "Tamanho mínimo (pt)", 0, 5, 0.1],
              ] as Array<[keyof MergeThresholds, string, number, number, number]>).map(
                ([key, label, min, max, step]) => (
                  <div key={key} className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">{label}</span>
                      <span className="tabular-nums">{mergeThresholds[key].toFixed(2)}</span>
                    </div>
                    <Slider
                      value={[mergeThresholds[key]]}
                      min={min}
                      max={max}
                      step={step}
                      onValueChange={(v) =>
                        setMergeThresholds((t) => ({ ...t, [key]: v[0] }))
                      }
                    />
                  </div>
                ),
              )}
              <button
                type="button"
                className="w-full text-xs px-2 py-1.5 rounded bg-primary text-primary-foreground"
                onClick={() => {
                  const raw = rawPageRunsRef.current;
                  if (!raw || Object.keys(raw).length === 0) {
                    toast.error("Nenhum PDF carregado");
                    return;
                  }
                  const edits = textItems.filter((t) => t.current !== t.original).length;
                  const { items, log } = recomputeNativeFromRaw(raw, mergeThresholds);
                  setTextItems(items);
                  setMergeLog(log);
                  toast.success(
                    `Agrupamento reaplicado${edits > 0 ? ` (${edits} edição(ões) descartada(s))` : ""}`,
                  );
                }}
              >
                Reaplicar agrupamento
              </button>
              <p className="text-[10px] text-muted-foreground leading-snug">
                Reaplicar usa as runs originais do pdf.js e descarta edições do
                texto detectado. Ajuste e teste com PDFs problemáticos.
              </p>
            </Card>
          )}

          {textItems.some((t) => t.source === "native") && (
            <Card className="p-3 space-y-3">
              <div className="flex items-center justify-between">
                <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                  Ajuste por fonte
                </Label>
                <button
                  type="button"
                  className="text-[10px] underline text-muted-foreground"
                  onClick={() => {
                    setPreviewFontScale({});
                    setWhiteoutFontFactor({});
                  }}
                  title="Restaurar 1.35× preview e 1.00× cobertura para todas as fontes"
                >
                  reset
                </button>
              </div>
              <p className="text-[10px] text-muted-foreground leading-snug">
                Escala da fonte do preview (cap-height → em) e fator de cobertura
                do whiteout, por <code>pdfjsFontId</code>. Use quando alguma
                fonte específica fica miúda, estourada ou com cobertura
                insuficiente.
              </p>
              {(() => {
                const ids = Array.from(
                  new Set(
                    textItems
                      .filter((t) => t.source === "native")
                      .map((t) => t.pdfjsFontId || "_default"),
                  ),
                ).sort();
                if (ids.length === 0) return null;
                return (
                  <ul className="space-y-2 max-h-72 overflow-auto pr-1">
                    {ids.map((id) => {
                      const scale = previewFontScale[id] ?? 1.0;
                      const factor = whiteoutFontFactor[id] ?? 1;
                      const meta = id === "_default" ? undefined : fontMeta[id];
                      const sample = textItems.find(
                        (t) => (t.pdfjsFontId || "_default") === id,
                      );
                      const label = meta?.cssFamily || meta?.name || id;
                      return (
                        <li key={id} className="space-y-1 border-t pt-2 first:border-t-0 first:pt-0">
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="truncate font-mono" title={id}>
                              {label}
                            </span>
                            <span className="text-muted-foreground tabular-nums">
                              {sample ? `${sample.pdfFontSize.toFixed(1)}pt` : ""}
                            </span>
                          </div>
                          <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                            <span>Preview ×</span>
                            <span className="tabular-nums">{scale.toFixed(2)}</span>
                          </div>
                          <Slider
                            value={[scale]}
                            min={0.8}
                            max={2}
                            step={0.01}
                            onValueChange={(v) =>
                              setPreviewFontScale((m) => ({ ...m, [id]: v[0] }))
                            }
                          />
                          <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                            <span>Cobertura ×</span>
                            <span className="tabular-nums">{factor.toFixed(2)}</span>
                          </div>
                          <Slider
                            value={[factor]}
                            min={0.5}
                            max={3}
                            step={0.05}
                            onValueChange={(v) =>
                              setWhiteoutFontFactor((m) => ({ ...m, [id]: v[0] }))
                            }
                          />
                        </li>
                      );
                    })}
                  </ul>
                );
              })()}
            </Card>
          )}

          {mergeLog.length > 0 && (
            <Card className="p-3 space-y-2">
              <div className="flex items-center justify-between">
                <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                  Log de runs por página
                </Label>
                <button
                  type="button"
                  className="text-[10px] underline text-muted-foreground"
                  onClick={() => {
                    const blob = new Blob([JSON.stringify(mergeLog, null, 2)], {
                      type: "application/json",
                    });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement("a");
                    a.href = url;
                    a.download = `${fileName || "pdf"}-merge-log.json`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                >
                  baixar JSON
                </button>
              </div>
              <ul className="text-[11px] space-y-1 max-h-40 overflow-auto">
                {mergeLog.map((p) => (
                  <li key={p.page} className="flex justify-between gap-2 tabular-nums">
                    <span>p.{p.page}</span>
                    <span className="text-muted-foreground">
                      {p.rawCount} → {p.mergedCount}
                      {p.merges.length > 0 ? ` · ${p.merges.length} merges` : ""}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="text-[10px] text-muted-foreground leading-snug">
                JSON inclui texto, métricas (fontSize, baseline, gap) e bbox de
                cada run antes e depois do merge.
              </p>
            </Card>
          )}

          {editedItems.length > 0 && (
            <Card className="p-3 space-y-2">
              <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                Pré-visualização do export
              </Label>
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                {editedItems.length} edição(ões) ·{" "}
                <span className="text-emerald-600">
                  {exportPlan.willUseOriginal.length} c/ fonte original
                </span>
                {exportPlan.willFallback.length > 0 && (
                  <>
                    {" · "}
                    <span className="text-rose-600">
                      {exportPlan.willFallback.length} bloqueado(s)
                    </span>
                  </>
                )}
              </p>
              {exportPlan.willFallback.length > 0 && (
                <div className="text-[11px] rounded border border-amber-300/60 bg-amber-50 text-amber-900 px-2 py-1.5 leading-snug space-y-1">
                  <div>
                    Estes trechos não serão editados/exportados enquanto a fonte original
                    não for identificada:
                  </div>
                  <ul className="max-h-28 overflow-auto space-y-0.5">
                    {exportPlan.willFallback.slice(0, 6).map((t) => (
                      <li key={t.id} className="truncate">
                        · p.{t.page} "{t.original}"
                        {t.fontName ? (
                          <span className="text-amber-700/80"> · {t.fontName}</span>
                        ) : null}
                      </li>
                    ))}
                    {exportPlan.willFallback.length > 6 && (
                      <li>+{exportPlan.willFallback.length - 6} mais…</li>
                    )}
                  </ul>
                </div>
              )}
            </Card>
          )}

          {exportReport && (
            <Card className="p-3 space-y-2">
              <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                Relatório do export
              </Label>
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                {exportReport.edited} editado(s) ·{" "}
                <span className="text-emerald-600">
                  {exportReport.customFontUsed} c/ fonte original
                </span>
                {exportReport.fallbackUsed > 0 && (
                  <>
                    {" "}
                    ·{" "}
                    <span className="text-amber-600">
                      {exportReport.fallbackUsed} c/ fonte padrão
                    </span>
                  </>
                )}
                {exportReport.skipped > 0 && (
                  <>
                    {" "}
                    ·{" "}
                    <span className="text-rose-600">
                      {exportReport.skipped} bloqueado(s)
                    </span>
                  </>
                )}
              </p>
              {exportReport.fallbackUsed > 0 && !forceOriginalFont && (
                <div className="text-[11px] rounded border border-amber-300/60 bg-amber-50 text-amber-900 px-2 py-1.5 leading-snug space-y-1">
                  <div>
                    Não foi possível extrair a fonte original de{" "}
                    {exportReport.fallbackUsed} trecho(s); foi usada uma variante
                    padrão equivalente:
                  </div>
                  <ul className="max-h-28 overflow-auto space-y-0.5">
                    {exportReport.fallbackItems
                      .filter((f) => f.variant)
                      .slice(0, 6)
                      .map((f, i) => (
                        <li key={i} className="truncate">
                          · p.{f.page} "{f.text}" →{" "}
                          <span className="font-medium">{f.variant}</span>
                          {(f.bold || f.italic) && (
                            <span className="text-amber-700/80">
                              {" "}
                              · {f.bold ? "bold" : ""}
                              {f.bold && f.italic ? "+" : ""}
                              {f.italic ? "italic" : ""}
                            </span>
                          )}
                        </li>
                      ))}
                  </ul>
                </div>
              )}
              {exportReport.boldMismatches.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[11px] font-medium text-muted-foreground">
                    Divergências em trechos em negrito:
                  </p>
                  <ul className="text-[11px] space-y-1 max-h-40 overflow-auto">
                    {exportReport.boldMismatches.slice(0, 8).map((m, i) => (
                      <li
                        key={i}
                        className="rounded border border-amber-300/60 bg-amber-50 text-amber-900 px-2 py-1 leading-snug"
                      >
                        <div className="truncate font-semibold">
                          p.{m.page} · "{m.current}"
                        </div>
                        <div>{m.reason}</div>
                      </li>
                    ))}
                    {exportReport.boldMismatches.length > 8 && (
                      <li className="text-muted-foreground">
                        +{exportReport.boldMismatches.length - 8} mais…
                      </li>
                    )}
                  </ul>
                </div>
              )}
              {exportReport.skipped > 0 && (
                <div className="text-[11px] rounded border border-rose-300/60 bg-rose-50 text-rose-900 px-2 py-1.5 leading-snug">
                  {exportReport.skipped} edição(ões) foram bloqueadas porque a fonte original não foi identificada.
                </div>
              )}
              {exportReport.mismatches.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[11px] font-medium text-muted-foreground">
                    Divergências de métrica:
                  </p>
                  <ul className="text-[11px] space-y-1 max-h-40 overflow-auto">
                    {exportReport.mismatches.slice(0, 8).map((m, i) => (
                      <li
                        key={i}
                        className="rounded bg-muted/60 px-2 py-1 leading-snug"
                      >
                        <div className="truncate">
                          p.{m.page} · "{m.current}"
                        </div>
                        <div className="text-muted-foreground">
                          largura {Math.round(m.measuredWidth)}/
                          {Math.round(m.expectedWidth)} ({Math.round(m.ratio * 100)}%)
                          {Math.abs(m.rotation) > 0.5 && (
                            <> · rot {Math.round(m.rotation)}°</>
                          )}{" "}
                          · {m.usedFont === "original" ? "fonte original" : "fonte padrão"}
                        </div>
                      </li>
                    ))}
                    {exportReport.mismatches.length > 8 && (
                      <li className="text-muted-foreground">
                        +{exportReport.mismatches.length - 8} mais…
                      </li>
                    )}
                  </ul>
                </div>
              )}
            </Card>
          )}

          {ocrWords.length > 0 && (
            <Card className="p-3 space-y-3">
              <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                Filtros OCR
              </Label>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span>Confiança mínima</span>
                  <span className="text-muted-foreground">{ocrMinConfidence}%</span>
                </div>
                <Slider
                  value={[ocrMinConfidence]}
                  min={0}
                  max={100}
                  step={1}
                  onValueChange={(v) => setOcrMinConfidence(v[0])}
                />
                <p className="text-[10px] text-muted-foreground">
                  {ocrWords.filter((w) => w.confidence >= ocrMinConfidence).length} /{" "}
                  {ocrWords.length} palavras incluídas
                </p>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs">Agrupar em linhas</span>
                <input
                  type="checkbox"
                  checked={groupOcrLines}
                  onChange={(e) => setGroupOcrLines(e.target.checked)}
                  className="size-4"
                />
              </div>
            </Card>
          )}

          {pdfBytes && (
            <Card className="p-3 space-y-2">
              <Label className="text-xs uppercase tracking-wide text-muted-foreground">
                PDFs escaneados
              </Label>
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                Se o texto não foi detectado, rode OCR para reconhecer palavras
                de imagens (português + inglês).
              </p>
              <Button
                variant="outline"
                size="sm"
                className="w-full"
                disabled={ocrRunning}
                onClick={runOcr}
              >
                {ocrRunning ? (
                  <>
                    <Loader2 className="size-4 mr-1.5 animate-spin" />
                    {Math.round(ocrProgress * 100)}%
                  </>
                ) : (
                  <>
                    <ScanText className="size-4 mr-1.5" />
                    Executar OCR
                  </>
                )}
              </Button>
            </Card>
          )}
        </aside>

        {/* Canvas area */}
        <main className="flex-1 min-w-0">
          {!pdfBytes ? (
            <div
              className="border-2 border-dashed rounded-xl bg-background flex flex-col items-center justify-center p-16 text-center cursor-pointer hover:border-primary/50 transition-colors"
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const f = e.dataTransfer.files?.[0];
                if (f && f.type === "application/pdf") handleFile(f);
              }}
            >
              <Upload className="size-10 text-muted-foreground mb-3" />
              <h2 className="text-lg font-semibold">Solte um PDF aqui</h2>
              <p className="text-sm text-muted-foreground mt-1">
                ou clique para escolher um arquivo
              </p>
            </div>
          ) : (
            <div ref={containerRef} className="space-y-6">
              {pages.map((dim, i) => {
                const pageNum = i + 1;
                return (
                  <div
                    key={pageNum}
                    className="relative mx-auto shadow-lg rounded-md overflow-hidden bg-white"
                    style={{
                      width: dim.width,
                      height: dim.height,
                      cursor: tool === "text" ? "crosshair" : "default",
                    }}
                    onClick={(e) => onPageClick(e, i)}
                  >
                    <canvas
                      ref={(el) => {
                        if (el) canvasRefs.current.set(pageNum, el);
                      }}
                      className="block pointer-events-none"
                    />
                    {debugMerge &&
                      allTextItems
                        .filter((t) => t.page === pageNum && t.source === "native")
                        .map((t) => (
                          <div key={`dbg-${t.id}`} className="pointer-events-none">
                            <div
                              style={{
                                position: "absolute",
                                left: t.x,
                                top: t.y,
                                width: t.width,
                                height: t.height,
                                outline: "1px dashed rgba(220,38,38,0.7)",
                                background: "rgba(220,38,38,0.04)",
                              }}
                            />
                            <div
                              style={{
                                position: "absolute",
                                left: t.x,
                                top: Math.max(0, t.y - 14),
                                fontSize: 10,
                                lineHeight: "12px",
                                padding: "1px 4px",
                                background: "rgba(220,38,38,0.85)",
                                color: "#fff",
                                borderRadius: 2,
                                whiteSpace: "nowrap",
                                fontFamily: "ui-monospace, monospace",
                              }}
                            >
                              {t.pdfjsFontId || "?"} · sz{t.pdfFontSize.toFixed(1)} · bl{t.pdfBaselineY.toFixed(1)}
                            </div>
                          </div>
                        ))}
                    {/* Whiteout preview for edited original text + visual coverage check */}
                    {allTextItems
                      .filter(
                        (t) =>
                          t.page === pageNum &&
                          (t.current !== t.original || editingItemId === t.id),
                      )
                      .filter((t) => {
                        if (!forceOriginalFont || t.source !== "native") return true;
                        const meta = t.pdfjsFontId ? fontMeta[t.pdfjsFontId] : undefined;
                        const fontBytes = t.pdfjsFontId ? fontDataRef.current.get(t.pdfjsFontId) : undefined;
                        return hasOriginalStyle(t, meta, fontBytes);
                      })
                      .map((t) => {
                        const fontKey = t.pdfjsFontId || "_default";
                        const meta = t.pdfjsFontId ? fontMeta[t.pdfjsFontId] : undefined;
                        const { fontFamily, isBold, isItalic } = getItemFontStyle(t, meta);
                        const previewScale = previewFontScale[fontKey] ?? 1.35;
                        const fitScale = getPreviewFitScale(t, fontFamily, isBold, isItalic);
                        const fittedFontSize = t.height * fitScale * previewScale;
                        const fontFactor = whiteoutFontFactor[fontKey] ?? 1;
                        const pad = computeWhiteoutPad(t, replaceMode, {
                          autoCoverage,
                          fontFactor,
                          isBold,
                        });
                        const hasRot = Math.abs(t.rotationDeg) > 0.5;
                        const whiteoutW = t.width + pad.padX * 2;
                        const whiteoutH = t.height + pad.padTop + pad.padBottom;
                        // Measure the original glyph box at the original
                        // pdf.js metrics so we know the actual inked area on
                        // the canvas; if the whiteout is smaller, flag it.
                        const orig = measureGlyphBox(
                          t.original,
                          t.height * previewScale,
                          fontFamily,
                          isBold,
                          isItalic,
                        );
                        const insufficient =
                          showCoverageCheck &&
                          (orig.height > whiteoutH + 0.5 || orig.width > whiteoutW + 0.5);
                        // Also check that the replacement fits inside the
                        // whiteout box at the chosen preview scale.
                        const replacement = measureGlyphBox(
                          t.current,
                          fittedFontSize,
                          fontFamily,
                          isBold,
                          isItalic,
                        );
                        const replacementOverflow =
                          showCoverageCheck &&
                          (replacement.height > whiteoutH + 0.5 ||
                            replacement.width > whiteoutW + 0.5);
                        return (
                          <div key={`whiteout-wrap-${t.id}`} className="pointer-events-none">
                            <div
                              key={`whiteout-${t.id}`}
                              style={whiteoutStyleFromPad(t, pad, hasRot)}
                            />
                            {(insufficient || replacementOverflow) && (
                              <>
                                <div
                                  style={{
                                    position: "absolute",
                                    left: t.x - pad.padX,
                                    top: hasRot
                                      ? t.y + t.height + pad.padBottom
                                      : t.y - pad.padTop,
                                    width: whiteoutW,
                                    height: whiteoutH,
                                    transform: hasRot
                                      ? `translateY(-100%) rotate(${t.rotationDeg}deg)`
                                      : undefined,
                                    transformOrigin: hasRot ? "0 100%" : "top left",
                                    outline: "2px solid rgba(220,38,38,0.95)",
                                    background: "rgba(220,38,38,0.10)",
                                    boxShadow:
                                      "0 0 0 1px rgba(255,255,255,0.6) inset",
                                  }}
                                />
                                <div
                                  style={{
                                    position: "absolute",
                                    left: t.x - pad.padX,
                                    top: Math.max(0, (hasRot ? t.y + t.height : t.y) - pad.padTop - 28),
                                    fontSize: 10,
                                    lineHeight: "12px",
                                    padding: "2px 6px",
                                    background: "rgba(220,38,38,0.95)",
                                    color: "#fff",
                                    borderRadius: 3,
                                    whiteSpace: "nowrap",
                                    fontFamily: "ui-monospace, monospace",
                                    boxShadow: "0 1px 3px rgba(0,0,0,0.25)",
                                  }}
                                >
                                  COBERTURA INSUFICIENTE · {fontKey} · whiteout {whiteoutW.toFixed(1)}×{whiteoutH.toFixed(1)} · glyph {Math.max(orig.width, replacement.width).toFixed(1)}×{Math.max(orig.height, replacement.height).toFixed(1)} · scale {previewScale.toFixed(2)}× · fator {fontFactor.toFixed(2)}
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })}
                    {/* Editable existing text layer */}
                    {showEditLayer &&
                      allTextItems
                        .filter((t) => t.page === pageNum)
                        .slice()
                        .sort((a, b) => b.width * b.height - a.width * a.height)
                        .map((t) => {
                          const isEdited = t.current !== t.original;
                          const isEditing = editingItemId === t.id;
                          const meta = t.pdfjsFontId ? fontMeta[t.pdfjsFontId] : undefined;
                          const canEditOriginal = hasOriginalStyle(
                            t,
                            meta,
                            t.pdfjsFontId ? fontDataRef.current.get(t.pdfjsFontId) : undefined,
                          );
                          const { fontFamily, isBold, isItalic } = getItemFontStyle(t, meta);
                          const fitScale = getPreviewFitScale(t, fontFamily, isBold, isItalic);
                          // pdf.js reports glyph cap-height in `height`; CSS
                          // font-size sets the em box, which is ~1.35x the
                          // cap-height by default. The factor is per-font so
                          // specific PDF fonts can be tuned individually.
                          const fontKey = t.pdfjsFontId || "_default";
                          const previewScale = previewFontScale[fontKey] ?? 1.0;
                          const fittedFontSize = t.height * fitScale * previewScale;
                          const textColor = t.color || "#000";
                          const markKey = snippetKeyOf(t);
                          const isMarked = markedKeys.has(markKey);
                          return (
                            <div
                              key={t.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (tool === "mark") {
                                  void toggleMark(t);
                                  return;
                                }
                                if (tool !== "select") return;
                                if (forceOriginalFont && t.source === "native" && !canEditOriginal) {
                                  toast.error("Fonte original não identificada — use Docling ou outro PDF antes de editar este trecho.");
                                  return;
                                }
                                setEditingItemId(t.id);
                              }}
                              style={{
                                ...getTextBoxStyle(t),
                                cursor:
                                  tool === "mark"
                                    ? "pointer"
                                    : tool === "select"
                                    ? "text"
                                    : "default",
                                background: isMarked
                                  ? "rgba(250,204,21,0.45)"
                                  : isEditing
                                  ? "rgba(255,255,255,1)"
                                  : isEdited
                                  ? "rgba(255,235,150,0.55)"
                                  : t.source === "ocr"
                                  ? "rgba(34,197,94,0.08)"
                                  : "rgba(59,130,246,0.001)",
                                outline: isMarked
                                  ? "1.5px solid rgb(202,138,4)"
                                  : isEditing
                                  ? "1.5px solid hsl(220 90% 56%)"
                                  : "none",
                              }}
                              className="hover:bg-blue-200/30 transition-colors"
                            >
                              {isEditing ? (
                                <input
                                  autoFocus
                                  value={t.current}
                          onChange={(e) => {
                            const v = e.target.value;
                            if (t.source === "ocr") {
                              setOcrEdits((m) => ({ ...m, [t.id]: v }));
                            } else {
                              setTextItems((arr) =>
                                arr.map((x) => (x.id === t.id ? { ...x, current: v } : x)),
                              );
                            }
                          }}
                                  onBlur={() => setEditingItemId(null)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === "Escape")
                                      setEditingItemId(null);
                                  }}
                                  className="w-full h-full bg-white outline-none border-none p-0 m-0"
                                  style={{
                                    fontSize: fittedFontSize,
                                    lineHeight: 1,
                                    color: textColor,
                                    fontFamily,
                                    fontWeight: isBold ? 700 : 400,
                                    fontStyle: isItalic ? "italic" : "normal",
                                  }}
                                />
                              ) : isEdited ? (
                                <span
                                  style={{
                                    fontSize: fittedFontSize,
                                    lineHeight: 1,
                                    color: textColor,
                                    fontFamily,
                                    fontWeight: isBold ? 700 : 400,
                                    fontStyle: isItalic ? "italic" : "normal",
                                    whiteSpace: "pre",
                                    display: "inline-block",
                                  }}
                                >
                                  {t.current}
                                </span>
                              ) : null}
                            </div>
                          );
                        })}
                    {/* Overlay annotations */}
                    {annotations
                      .filter((a) => a.page === pageNum)
                      .map((a) => {
                        const isSelected = a.id === selectedId;
                        if (a.kind === "text") {
                          return (
                            <div
                              key={a.id}
                              onPointerDown={(e) => {
                                if (editingId === a.id) return;
                                startDrag(e, a.id);
                              }}
                              onDoubleClick={(e) => {
                                e.stopPropagation();
                                setEditingId(a.id);
                              }}
                              style={{
                                position: "absolute",
                                left: a.x,
                                top: a.y,
                                color: a.color,
                                fontSize: a.fontSize,
                                lineHeight: 1,
                                fontFamily: "Helvetica, Arial, sans-serif",
                                cursor: editingId === a.id ? "text" : "move",
                                outline: isSelected
                                  ? "1.5px dashed hsl(var(--primary, 220 90% 56%))"
                                  : "none",
                                outlineOffset: 2,
                                whiteSpace: "pre",
                                userSelect: editingId === a.id ? "text" : "none",
                              }}
                            >
                              {editingId === a.id ? (
                                <input
                                  autoFocus
                                  value={a.text}
                                  onChange={(e) =>
                                    setAnnotations((arr) =>
                                      arr.map((x) =>
                                        x.id === a.id ? { ...x, text: e.target.value } : x
                                      )
                                    )
                                  }
                                  onBlur={() => setEditingId(null)}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") setEditingId(null);
                                  }}
                                  className="bg-transparent outline-none border-none p-0 m-0"
                                  style={{
                                    color: a.color,
                                    fontSize: a.fontSize,
                                    fontFamily: "inherit",
                                    width: Math.max(60, a.text.length * a.fontSize * 0.6),
                                  }}
                                />
                              ) : (
                                a.text
                              )}
                            </div>
                          );
                        }
                        return (
                          <img
                            key={a.id}
                            src={a.dataUrl}
                            alt="assinatura"
                            draggable={false}
                            onPointerDown={(e) => startDrag(e as unknown as React.PointerEvent, a.id)}
                            style={{
                              position: "absolute",
                              left: a.x,
                              top: a.y,
                              width: a.width,
                              height: a.height,
                              cursor: "move",
                              outline: isSelected
                                ? "1.5px dashed hsl(var(--primary, 220 90% 56%))"
                                : "none",
                              outlineOffset: 2,
                              userSelect: "none",
                            }}
                          />
                        );
                      })}
                    <div className="absolute bottom-2 right-3 text-[10px] text-muted-foreground bg-background/70 px-1.5 rounded">
                      Página {pageNum} / {pages.length}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </main>
      </div>

      {/* Signature modal */}
      {sigOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <Card className="p-5 w-full max-w-md">
            <h3 className="font-semibold mb-1">Desenhe sua assinatura</h3>
            <p className="text-xs text-muted-foreground mb-3">
              Use o mouse ou o dedo na área abaixo.
            </p>
            <canvas
              ref={sigCanvasRef}
              width={440}
              height={180}
              className="border rounded bg-white w-full touch-none"
              onPointerDown={sigStart}
              onPointerMove={sigMove}
              onPointerUp={sigEnd}
              onPointerLeave={sigEnd}
            />
            <div className="flex justify-between mt-3">
              <Button variant="ghost" size="sm" onClick={sigClear}>
                Limpar
              </Button>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setSigOpen(false)}>
                  Cancelar
                </Button>
                <Button size="sm" onClick={sigApply}>
                  Adicionar
                </Button>
              </div>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
