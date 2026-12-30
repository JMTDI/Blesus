/**
 * Extract plain text from common attachment types for search indexing.
 *
 * Supported formats:
 *  - PDF  — pdfjs text layer; falls back to Windows OCR (Windows) or
 *           Tesseract.js (macOS/Linux) for image-only pages
 *  - DOCX — mammoth.extractRawText
 *  - XLSX / XLS — xlsx sheet_to_csv
 *  - text/* — plain UTF-8 decode
 *
 * Returns null when the content type is unsupported or extraction fails.
 *
 * The parsing libraries are large, so each is imported when first needed.
 */

import type { Worker as TesseractWorker } from "tesseract.js";
import { invoke } from "@tauri-apps/api/core";
import { getOcrCache, setOcrCache } from "@/lib/db";
import type { OcrWord } from "@/lib/db";

/**
 * URL that pdf.js uses to locate its native-code decoders.
 *
 * Without this set, image-only PDFs that embed JBig2- or JPEG2000-compressed
 * bitmaps (common in scanned faxes, MFP scans and many marketing newsletters)
 * fail to decode with:
 *
 *   JBig2CCITTFaxImage#instantiateWasm: Ensure that the `wasmUrl` API
 *   parameter is provided.
 *   Failed to resolve module specifier 'nulljbig2_nowasm_fallback.js'
 *
 * — which means pdf.js silently emits zero text content for the whole page,
 * making the attachment unindexable for search.
 *
 * The four .wasm files plus their *_nowasm_fallback.js siblings live under
 * `public/pdfjs-wasm/` (so Vite serves them at /pdfjs-wasm/). pdf.js
 * concatenates this URL with the filename it needs, so a trailing slash is
 * mandatory.
 */
const PDFJS_WASM_URL = "/pdfjs-wasm/";

/** Characters per page below which we fall back to OCR */
const OCR_THRESHOLD = 100;

/** Max decoded attachment size to attempt extraction (~5 MB in base64 ≈ ~7.3 MB b64) */
const MAX_B64_LEN = 7_340_032; // 5 MB * (4/3)

/** Max extracted characters to store per attachment */
const MAX_CHARS = 20_000;

/** Cache key passed from the indexer so OCR results are stored for the viewer.
 *  The cache is found by Message-ID, which survives an IMAP MOVE; without one,
 *  by folder and UID, since UIDs repeat between folders. */
export interface OcrCacheKey {
  accountId: number;
  uid: number;
  attachmentIndex: number;
  folderPath?: string;
  messageIdHeader?: string | null;
}

// Lazy singleton Tesseract worker (non-Windows fallback)
let _ocrWorker: TesseractWorker | null = null;

async function getTesseractWorker() {
  if (!_ocrWorker) {
    const { default: { createWorker } } = await import("tesseract.js");
    const workerUrl = new URL(
      "tesseract.js/dist/worker.min.js",
      import.meta.url,
    ).href;
    _ocrWorker = await createWorker("eng", 1, { workerPath: workerUrl });
  }
  return _ocrWorker;
}

function b64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function extractPdfText(
  b64: string,
  cacheKey?: OcrCacheKey,
  forceOcr?: boolean,
  onProgress?: (pageNum: number, totalPages: number) => void,
): Promise<string> {
  const data = b64ToUint8Array(b64);
  // Pass `wasmUrl` so the worker can locate jbig2.wasm / openjpeg.wasm /
  // qcms_bg.wasm / quickjs-eval.wasm. Without this, any page that uses
  // JBig2 (faxes) or JPEG2000 image streams returns zero characters.
  const pdfjsLib = await import("@/lib/pdfjs");
  const pdf = await pdfjsLib.getDocument({
    data,
    wasmUrl: PDFJS_WASM_URL,
  } as Parameters<typeof pdfjsLib.getDocument>[0]).promise;
  const parts: string[] = [];

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    onProgress?.(pageNum, pdf.numPages);
    const page = await pdf.getPage(pageNum);
    const textContent = await page.getTextContent();
    const pageText = textContent.items
      .flatMap((item) => ("str" in item && typeof (item as { str: unknown }).str === "string" ? [(item as { str: string }).str] : []))
      .join(" ")
      .trim();

    const meaningfulChars = pageText.replace(/\s+/g, "").length;
    if (!forceOcr && meaningfulChars >= OCR_THRESHOLD) {
      parts.push(pageText);
      // Cache text-layer content in attachment_ocr_cache (same store as OCR
      // results) so it is keyed by message_id_header and survives IMAP MOVE.
      // Without this, text-based PDFs lose their extracted text when
      // pruneSearchIndex removes the old folder's search_index row before
      // indexNewArrivals stamps the new UID — causing an unnecessary rescan
      // and a window where the message is absent from search results.
      if (cacheKey && !forceOcr) {
        const words: OcrWord[] = pageText
          .split(/\s+/)
          .filter(Boolean)
          .map((text) => ({ text, x: 0, y: 0, w: 0, h: 0 }));
        setOcrCache(
          cacheKey.accountId, cacheKey.uid,
          cacheKey.attachmentIndex, pageNum, words,
          cacheKey.messageIdHeader, cacheKey.folderPath,
        ).catch(() => {});
      }
      continue;
    }

    // Image-only page — check cache first before rendering/OCR-ing.
    if (cacheKey && !forceOcr) {
      const cached = await getOcrCache(
        cacheKey.accountId, cacheKey.uid, cacheKey.attachmentIndex, pageNum,
        cacheKey.folderPath, cacheKey.messageIdHeader,
      ).catch(() => null);
      if (cached && cached.length > 0) {
        parts.push(cached.map((w) => w.text).join(" ").trim());
        continue;
      }
    }

    const OCR_SCALE = 2.0;
    const MAX_OCR_PX = 2048;
    const rawVp = page.getViewport({ scale: OCR_SCALE });
    const clamp = Math.min(1, MAX_OCR_PX / Math.max(rawVp.width, rawVp.height));
    const ocrScale = OCR_SCALE * clamp;
    const viewport = page.getViewport({ scale: ocrScale });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) continue;
    await page.render({ canvasContext: ctx as unknown as CanvasRenderingContext2D, viewport, canvas }).promise;

    // Try Windows OCR first
    let ocrText = "";
    try {
      const pngBase64 = canvas.toDataURL("image/png").split(",")[1];
      const words = await invoke<OcrWord[]>("ocr_page", { pngBase64 });
      ocrText = words.map(w => w.text).join(" ");
      // Store bounding boxes in the persistent cache so the viewer is instant
      if (cacheKey && words.length > 0) {
        // Coordinates are in OCR-canvas px; scale down to scale-1.0 px so the
        // viewer can re-scale to its own display scale.
        const toScale1 = 1 / ocrScale;
        const normalised: OcrWord[] = words.map(w => ({
          text: w.text,
          x: w.x * toScale1,
          y: w.y * toScale1,
          w: w.w * toScale1,
          h: w.h * toScale1,
        }));
        setOcrCache(
          cacheKey.accountId, cacheKey.uid,
          cacheKey.attachmentIndex, pageNum, normalised,
          cacheKey.messageIdHeader, cacheKey.folderPath,
        ).catch(() => {});
      }
    } catch (err) {
      console.warn(`[OCR] Windows OCR unavailable (page ${pageNum}), falling back to Tesseract:`, err);
      // Not on Windows — fall back to Tesseract.js
      try {
        const worker = await getTesseractWorker();
        const { data: { text } } = await worker.recognize(canvas);
        ocrText = text;
      } catch {
        // OCR unavailable on this page
      }
    }

    if (ocrText.trim()) parts.push(ocrText.trim());
  }

  return parts.join("\n\n");
}

async function extractDocxText(b64: string): Promise<string> {
  const bytes = b64ToUint8Array(b64);
  const { default: mammoth } = await import("mammoth");
  const result = await mammoth.extractRawText({
    arrayBuffer: bytes.buffer as ArrayBuffer,
  });
  return result.value;
}

function extractEmlText(b64: string): string {
  const raw = new TextDecoder().decode(b64ToUint8Array(b64));

  // Split headers from body at the first blank line
  const blankLine = raw.indexOf("\r\n\r\n") !== -1 ? "\r\n\r\n" : "\n\n";
  const blankIdx = raw.indexOf(blankLine);
  const headerSection = blankIdx >= 0 ? raw.slice(0, blankIdx) : raw;
  const bodySection = blankIdx >= 0 ? raw.slice(blankIdx + blankLine.length) : "";

  // Extract useful headers
  const headerParts: string[] = [];
  const headerLines = headerSection.replace(/\r\n/g, "\n");
  for (const field of ["subject", "from", "to", "cc", "date"]) {
    const match = new RegExp(`^${field}:\\s*(.+(?:\\n[ \\t].+)*)`, "im").exec(headerLines);
    if (match) headerParts.push(match[1]!.replace(/\n[ \t]+/g, " ").trim());
  }

  // Detect boundary for multipart messages
  const boundaryMatch = /boundary=["']?([^"'\r\n;]+)["']?/i.exec(headerSection);
  const parts: string[] = [...headerParts];

  if (boundaryMatch) {
    // Multipart: split on the boundary and extract text/* parts
    const boundary = "--" + boundaryMatch[1]!.trim();
    const segments = bodySection.split(new RegExp(
      boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    ));
    for (const seg of segments) {
      const segBlank = seg.indexOf("\r\n\r\n") !== -1 ? "\r\n\r\n" : "\n\n";
      const segBlankIdx = seg.indexOf(segBlank);
      if (segBlankIdx < 0) continue;
      const segHeaders = seg.slice(0, segBlankIdx).toLowerCase();
      const segBody = seg.slice(segBlankIdx + segBlank.length).trim();
      if (!segBody) continue;

      if (segHeaders.includes("text/plain")) {
        parts.push(segBody);
      } else if (segHeaders.includes("text/html")) {
        parts.push(
          segBody
            .replace(/<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<script[\s\S]*?<\/script>/gi, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/&nbsp;/gi, " ")
            .replace(/&amp;/gi, "&")
            .replace(/&lt;/gi, "<")
            .replace(/&gt;/gi, ">")
            .replace(/&quot;/gi, '"')
            .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(parseInt(n, 10)))
            .replace(/&[a-z]{2,8};/gi, " ")
            .replace(/\s+/g, " ")
            .trim(),
        );
      }
    }
  } else {
    // Single-part message — use body as-is (likely text/plain)
    const isHtmlBody = /content-type:\s*text\/html/i.test(headerSection);
    if (isHtmlBody) {
      parts.push(
        bodySection
          .replace(/<style[\s\S]*?<\/style>/gi, " ")
          .replace(/<script[\s\S]*?<\/script>/gi, " ")
          .replace(/<[^>]+>/g, " ")
          .replace(/&nbsp;/gi, " ")
          .replace(/&amp;/gi, "&")
          .replace(/&lt;/gi, "<")
          .replace(/&gt;/gi, ">")
          .replace(/&quot;/gi, '"')
          .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(parseInt(n, 10)))
          .replace(/&[a-z]{2,8};/gi, " ")
          .replace(/\s+/g, " ")
          .trim(),
      );
    } else {
      parts.push(bodySection.trim());
    }
  }

  return parts.filter(Boolean).join("\n\n");
}

async function extractXlsxText(b64: string): Promise<string> {
  const bytes = b64ToUint8Array(b64);
  const XLSX = await import("xlsx");
  const wb = XLSX.read(bytes, { type: "array" });
  const parts: string[] = [];
  for (const name of wb.SheetNames) {
    const sheet = wb.Sheets[name];
    if (!sheet) continue;
    parts.push(XLSX.utils.sheet_to_csv(sheet));
  }
  return parts.join("\n");
}

/**
 * Extracts indexable text from an attachment.
 *
 * @param b64         Base-64 encoded attachment bytes
 * @param contentType MIME type of the attachment
 * @param filename    Original filename (used as fallback for type detection)
 * @param cacheKey    When provided, OCR bounding boxes are stored in the DB cache
 * @returns Extracted text (up to MAX_CHARS), or null if unsupported / too large
 */
export async function extractAttachmentText(
  b64: string,
  contentType: string,
  filename: string | null,
  cacheKey?: OcrCacheKey,
  forceOcr?: boolean,
  onProgress?: (pageNum: number, totalPages: number) => void,
): Promise<string | null> {
  if (b64.length > MAX_B64_LEN) return null;

  const ct = contentType.toLowerCase();
  const ext = (filename ?? "").split(".").pop()?.toLowerCase() ?? "";

  const isPdf = ct === "application/pdf" || ct.includes("/pdf") || ext === "pdf";
  const isDocx =
    ct.includes("wordprocessingml.document") ||
    ct === "application/msword" ||
    ext === "docx";
  const isXlsx =
    ct.includes("spreadsheetml.sheet") ||
    ct === "application/vnd.ms-excel" ||
    ct.includes("excel") ||
    ext === "xlsx" ||
    ext === "xls";
  const isHtml = ct === "text/html" || ext === "html" || ext === "htm";
  const isEml = ct === "message/rfc822" || ct === "message/email" || ext === "eml";
  const isText =
    !isHtml &&
    !isEml &&
    (ct.startsWith("text/") || ["txt", "csv", "md", "json", "xml"].includes(ext));

  try {
    let text: string;
    if (isPdf) {
      text = await extractPdfText(b64, cacheKey, forceOcr, onProgress);
    } else if (isDocx) {
      text = await extractDocxText(b64);
    } else if (isXlsx) {
      text = await extractXlsxText(b64);
    } else if (isEml) {
      text = extractEmlText(b64);
    } else if (isHtml) {
      const raw = new TextDecoder().decode(b64ToUint8Array(b64));
      text = raw
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(parseInt(n, 10)))
        .replace(/&[a-z]{2,8};/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
    } else if (isText) {
      text = new TextDecoder().decode(b64ToUint8Array(b64));
    } else {
      return null;
    }
    const trimmed = text.trim();
    return trimmed.length > 0 ? trimmed.slice(0, MAX_CHARS) : null;
  } catch (err) {
    console.error("[extractAttachmentText] failed for", filename, ":", err);
    return null;
  }
}

