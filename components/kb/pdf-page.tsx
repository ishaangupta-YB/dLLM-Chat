"use client";
// One PDF page rendered with pdf.js onto a canvas, with optional bbox
// overlays (PDF points, origin top-left) for the cited span. The original
// bytes come from the KB store; nothing is fetched from the network.
import { useEffect, useRef, useState } from "react";
import { LoaderCircleIcon } from "lucide-react";
import type { BBox } from "@/lib/kb/types";
import { getKbClient } from "@/lib/kb/client";

type PdfJs = typeof import("pdfjs-dist");
let pdfjsPromise: Promise<PdfJs> | null = null;

function loadPdfJs(): Promise<PdfJs> {
  pdfjsPromise ??= import("pdfjs-dist").then((pdfjs) => {
    // Shares the same-origin worker entry as chat attachments (CSP worker-src 'self').
    if (!pdfjs.GlobalWorkerOptions.workerPort) {
      pdfjs.GlobalWorkerOptions.workerPort = new Worker(new URL("../../lib/attachments/pdf.worker.ts", import.meta.url), {
        type: "module",
        name: "pdfjs",
      });
    }
    return pdfjs;
  });
  pdfjsPromise.catch(() => {
    pdfjsPromise = null;
  });
  return pdfjsPromise;
}

export function PdfPage({ docId, page, bboxes, width }: { docId: string; page: number; bboxes?: BBox[]; width: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; error?: string; w: number; h: number; scale: number }>({
    status: "loading",
    w: 0,
    h: 0,
    scale: 1,
  });

  useEffect(() => {
    let cancelled = false;
    let destroy: (() => void) | undefined;
    (async () => {
      const kb = getKbClient();
      const blob = await kb?.store.getOriginal(docId);
      if (!blob) throw new Error("The original file is not stored on this device.");
      const pdfjs = await loadPdfJs();
      const task = pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()), useSystemFonts: false, disableFontFace: true });
      destroy = () => void task.destroy();
      const doc = await task.promise;
      const p = await doc.getPage(Math.min(Math.max(1, page), doc.numPages));
      const base = p.getViewport({ scale: 1 });
      const scale = Math.max(0.2, width / base.width);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const viewport = p.getViewport({ scale: scale * dpr });
      const canvas = canvasRef.current;
      if (cancelled || !canvas) return;
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      await p.render({ canvas, viewport }).promise;
      if (!cancelled) setState({ status: "ready", w: base.width * scale, h: base.height * scale, scale });
    })().catch((err: unknown) => {
      if (!cancelled) setState((s) => ({ ...s, status: "error", error: err instanceof Error ? err.message : "Could not render the page." }));
    });
    return () => {
      cancelled = true;
      destroy?.();
    };
  }, [docId, page, width]);

  return (
    <div className="relative mx-auto" style={{ width: state.w || width, height: state.h || undefined }} data-testid="kb-pdf-page">
      <canvas
        ref={canvasRef}
        aria-label={`Page ${page}`}
        role="img"
        className={state.status === "ready" ? "block rounded-md border bg-white shadow-sm" : "hidden"}
        style={{ width: state.w || width, height: state.h || undefined }}
      />
      {state.status === "ready" &&
        bboxes?.map(([x0, y0, x1, y1], i) => (
          <div
            key={i}
            role="img"
            aria-label="Cited region"
            className="pointer-events-none absolute rounded-sm bg-amber-300/35 ring-2 ring-amber-500/70"
            style={{ left: x0 * state.scale, top: y0 * state.scale, width: (x1 - x0) * state.scale, height: (y1 - y0) * state.scale }}
          />
        ))}
      {state.status === "loading" && (
        <div className="flex h-60 items-center justify-center gap-2 text-muted-foreground text-sm">
          <LoaderCircleIcon className="size-4 animate-spin" /> Rendering page {page}…
        </div>
      )}
      {state.status === "error" && <p className="p-4 text-muted-foreground text-sm">{state.error}</p>}
    </div>
  );
}
