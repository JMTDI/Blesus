/**
 * pdf.js with its worker configured. Import this (dynamically) instead of
 * "pdfjs-dist" so the library is only downloaded when a PDF is handled.
 */
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerCode from "pdfjs-dist/build/pdf.worker.min.mjs?raw";

// Inline the worker as a blob URL — guarantees application/javascript MIME type
// regardless of how Tauri's custom protocol serves .mjs files.
pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(
  new Blob([pdfWorkerCode], { type: "application/javascript" }),
);

// pdfjs v5 checks window.location.origin and treats custom schemes like tauri://
// as opaque (origin === "null"). When origin is null, it wraps the workerSrc in a
// "CDN wrapper" blob that does `await import(originalUrl)`. That inner import() is
// blocked by our script-src CSP (which doesn't include blob:). Fix: override the
// static _isSameOrigin method to always return true so the CDN wrapper is skipped
// and pdfjs creates new Worker(blobUrl, {type:"module"}) directly.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(pdfjsLib.PDFWorker as any)._isSameOrigin = () => true;

export * from "pdfjs-dist";
