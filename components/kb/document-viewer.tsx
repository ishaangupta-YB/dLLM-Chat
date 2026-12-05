"use client";
// Document viewer for KB citations. Desktop: a resizable panel on the right
// of the chat. Mobile: a bottom sheet. Shows the canonical text around the
// cited span with the span highlighted (CSS Custom Highlight API, <mark>
// fallback) and steps through the answer's citations; PDFs can also show the
// rendered page with the cited boxes.
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, ChevronUpIcon, FileTextIcon, LoaderCircleIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useIsMobile } from "@/hooks/use-mobile";
import { getKbClient } from "@/lib/kb/client";
import type { KbCitation } from "@/lib/kb/contracts";
import type { CanonDoc } from "@/lib/kb/types";
import { takeViewerReturnFocus, useKbUiStore, type ViewerState } from "@/lib/kb/ui-store";
import { cn } from "@/lib/utils";
import { TierBadge, VerdictBadge } from "./citation-chip";
import { anchorCitation, citationLabel, locatorLabel, viewerWindow } from "./format";
import { PdfPage } from "./pdf-page";

const WIDTH_KEY = "kb-viewer-width";
const MIN_W = 320;
const HIGHLIGHT = "kb-cite";

/* ------------------------------------------------------------ canon cache */

const canonCache = new Map<string, Promise<CanonDoc | undefined>>();
function loadCanon(docId: string): Promise<CanonDoc | undefined> {
  let p = canonCache.get(docId);
  if (!p) {
    const kb = getKbClient();
    p = kb ? kb.service.canon(docId) : Promise.resolve(undefined);
    canonCache.set(docId, p);
    p.catch(() => canonCache.delete(docId));
    // Keep a handful of documents.
    if (canonCache.size > 6) canonCache.delete(canonCache.keys().next().value!);
  }
  return p;
}

function useCanon(docId: string) {
  const [state, setState] = useState<{ docId: string; doc?: CanonDoc; error?: string; loading: boolean }>({ docId, loading: true });
  if (state.docId !== docId) setState({ docId, loading: true });
  useEffect(() => {
    let cancelled = false;
    loadCanon(docId)
      .then((doc) => !cancelled && setState({ docId, doc, loading: false, error: doc ? undefined : "This document is no longer in your library." }))
      .catch((err: unknown) => !cancelled && setState({ docId, loading: false, error: err instanceof Error ? err.message : "Could not open the document." }));
    return () => {
      cancelled = true;
    };
  }, [docId]);
  return state;
}

/* ----------------------------------------------------------------- shell */

export function DocumentViewer() {
  const viewer = useKbUiStore((s) => s.viewer);
  const close = useKbUiStore((s) => s.closeViewer);
  const isMobile = useIsMobile();
  const onClose = useCallback(() => {
    close();
    const el = takeViewerReturnFocus();
    if (el?.isConnected) requestAnimationFrame(() => el.focus({ preventScroll: true }));
  }, [close]);

  if (!viewer) return null;
  if (isMobile) {
    return (
      <Sheet open onOpenChange={(o) => !o && onClose()}>
        <SheetContent
          side="bottom"
          data-kb-viewer
          data-testid="kb-viewer"
          showCloseButton={false}
          className="h-[85svh] gap-0 rounded-t-2xl p-0"
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          <SheetTitle className="sr-only">{viewer.docName}</SheetTitle>
          <SheetDescription className="sr-only">Document viewer with the cited passage highlighted.</SheetDescription>
          <ViewerBody viewer={viewer} onClose={onClose} />
        </SheetContent>
      </Sheet>
    );
  }
  return <DesktopPanel viewer={viewer} onClose={onClose} />;
}

function readWidth() {
  try {
    const v = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(v) && v >= MIN_W ? v : 480;
  } catch {
    return 480;
  }
}

function DesktopPanel({ viewer, onClose }: { viewer: ViewerState; onClose: () => void }) {
  const [width, setWidth] = useState(readWidth);
  const maxW = () => Math.max(MIN_W, Math.round(window.innerWidth * 0.6));
  const clamp = (w: number) => Math.min(maxW(), Math.max(MIN_W, Math.round(w)));
  const save = (w: number) => {
    try {
      localStorage.setItem(WIDTH_KEY, String(w));
    } catch {
      /* ignore */
    }
  };
  const drag = useRef<{ x: number; w: number } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    drag.current = { x: e.clientX, w: width };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    setWidth(clamp(drag.current.w + (drag.current.x - e.clientX)));
  };
  const onPointerUp = () => {
    if (!drag.current) return;
    drag.current = null;
    save(width);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 64 : 16;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const w = clamp(width + (e.key === "ArrowLeft" ? step : -step));
      setWidth(w);
      save(w);
    }
  };
  // Esc closes the panel when focus is inside it.
  const onPanelKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
    }
  };
  return (
    <aside
      data-kb-viewer
      data-testid="kb-viewer"
      aria-label={`Document viewer: ${viewer.docName}`}
      onKeyDown={onPanelKey}
      className="relative flex h-svh shrink-0 flex-col border-l bg-background"
      style={{ width }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize document viewer"
        aria-valuenow={width}
        aria-valuemin={MIN_W}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onKeyDown={onKeyDown}
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize outline-none after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 hover:after:bg-primary/50 focus-visible:after:bg-primary"
      />
      <ViewerBody viewer={viewer} onClose={onClose} width={width} />
    </aside>
  );
}

/* ------------------------------------------------------------------ body */

function ViewerBody({ viewer, onClose, width }: { viewer: ViewerState; onClose: () => void; width?: number }) {
  const step = useKbUiStore((s) => s.stepViewer);
  const citation: KbCitation | undefined = viewer.index >= 0 ? viewer.citations[viewer.index] : undefined;
  const canon = useCanon(viewer.docId);
  const isPdf = citation?.locator.page != null;
  const [view, setView] = useState<"text" | "page">("text");
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, [viewer.docId, viewer.index]);

  const loc = citation ? locatorLabel(citation.locator) : "";
  const total = viewer.citations.length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-start gap-2 border-b px-4 py-3">
        <FileTextIcon className="mt-1 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <h2 ref={headingRef} tabIndex={-1} className="truncate font-semibold text-sm outline-none" data-testid="kb-viewer-title">
            {viewer.docName}
          </h2>
          <p className="truncate text-muted-foreground text-xs">
            {citation ? `Source ${citation.n}${loc ? ` · ${loc}` : ""}` : "Whole document"}
          </p>
        </div>
        {total > 1 && (
          <div className="flex shrink-0 items-center gap-0.5" role="group" aria-label="Citations">
            <Button size="icon-sm" variant="ghost" className="size-7" aria-label="Previous citation" onClick={() => step(-1)}>
              <ChevronLeftIcon />
            </Button>
            <span className="min-w-10 text-center text-muted-foreground text-xs tabular-nums" aria-live="polite">
              {viewer.index + 1} / {total}
            </span>
            <Button size="icon-sm" variant="ghost" className="size-7" aria-label="Next citation" onClick={() => step(1)}>
              <ChevronRightIcon />
            </Button>
          </div>
        )}
        <Button size="icon-sm" variant="ghost" className="size-7 shrink-0" aria-label="Close document viewer" onClick={onClose}>
          <XIcon />
        </Button>
      </header>
      {citation && (
        <div className="flex flex-wrap items-center gap-1.5 border-b px-4 py-2">
          <VerdictBadge verdict={citation.verdict} />
          <TierBadge tier={citation.tier} />
          {isPdf && (
            <div role="radiogroup" aria-label="View" className="ml-auto inline-flex h-7 items-center rounded-md bg-muted/70 p-0.5 text-xs">
              {(["text", "page"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={view === v}
                  onClick={() => setView(v)}
                  className={cn(
                    "h-6 rounded px-2 font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                    view === v ? "bg-background text-foreground shadow-sm" : "text-muted-foreground",
                  )}
                >
                  {v === "text" ? "Text" : "Page"}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="kb-viewer-scroll">
        {view === "page" && citation && isPdf ? (
          <div className="p-4">
            <PdfPage docId={viewer.docId} page={citation.locator.page!} bboxes={citation.bboxes ?? citation.locator.bboxes} width={Math.max(240, (width ?? 400) - 40)} />
          </div>
        ) : canon.loading ? (
          <p className="flex items-center gap-2 p-4 text-muted-foreground text-sm">
            <LoaderCircleIcon className="size-4 animate-spin" /> Opening document…
          </p>
        ) : canon.doc ? (
          <TextView key={`${viewer.docId}:${viewer.index}`} text={canon.doc.text} citation={citation} />
        ) : (
          <div className="flex flex-col gap-3 p-4 text-sm">
            <p className="text-muted-foreground">{canon.error}</p>
            {citation && (
              <blockquote className="border-l-2 pl-3">
                <mark className="rounded-sm bg-amber-200/60 px-0.5 text-inherit dark:bg-amber-400/25">{citation.quote}</mark>
              </blockquote>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const supportsHighlights = () =>
  typeof CSS !== "undefined" && "highlights" in CSS && typeof (globalThis as { Highlight?: unknown }).Highlight === "function";

function TextView({ text, citation }: { text: string; citation?: KbCitation }) {
  const anchor = useMemo(() => (citation ? anchorCitation(text, citation) : null), [text, citation]);
  const [radius, setRadius] = useState({ before: 4_000, after: 4_000 });
  const win = useMemo(() => {
    if (!anchor || anchor.status === "missing") return { from: 0, to: Math.min(text.length, 12_000) };
    const a = viewerWindow(text, anchor.start, anchor.end, radius.before);
    const b = viewerWindow(text, anchor.start, anchor.end, radius.after);
    return { from: a.from, to: b.to };
  }, [anchor, text, radius]);
  const hl = anchor && anchor.status !== "missing" && anchor.end > anchor.start ? anchor : null;
  const hlRef = useRef<HTMLElement>(null);
  const [useApi] = useState(supportsHighlights);

  useEffect(() => {
    const el = hlRef.current;
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    if (!useApi) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    const reg = (CSS as unknown as { highlights: Map<string, unknown> }).highlights;
    const HighlightCtor = (globalThis as unknown as { Highlight: new (...r: Range[]) => unknown }).Highlight;
    reg.set(HIGHLIGHT, new HighlightCtor(range));
    return () => {
      reg.delete(HIGHLIGHT);
    };
  }, [useApi, hl?.start, hl?.end]);

  const Tag = useApi ? "span" : "mark";
  return (
    <div className="px-4 py-3">
      <style>{`::highlight(${HIGHLIGHT}){background-color:rgb(252 211 77 / 0.55);color:inherit}`}</style>
      {anchor?.status === "moved" && (
        <p className="mb-2 rounded-md bg-muted px-2.5 py-1.5 text-muted-foreground text-xs">
          The document changed since this answer. Showing the closest match.
        </p>
      )}
      {anchor?.status === "missing" && citation && (
        <p className="mb-2 rounded-md bg-destructive/10 px-2.5 py-1.5 text-destructive text-xs">
          The quoted passage is no longer in this document.
        </p>
      )}
      {win.from > 0 && (
        <Button variant="ghost" size="xs" className="mb-2 text-muted-foreground" onClick={() => setRadius((r) => ({ ...r, before: r.before + 8_000 }))}>
          <ChevronUpIcon /> Show more above
        </Button>
      )}
      <div className="whitespace-pre-wrap break-words font-serif text-[14px] text-foreground/90 leading-relaxed" data-testid="kb-viewer-text">
        {hl ? (
          <>
            {text.slice(win.from, hl.start)}
            <Tag
              ref={hlRef as never}
              data-testid="kb-viewer-highlight"
              data-highlight-api={useApi ? "custom" : "mark"}
              className={cn("scroll-mt-16 rounded-sm", !useApi && "bg-amber-200/70 text-inherit dark:bg-amber-400/30")}
            >
              {text.slice(hl.start, hl.end)}
            </Tag>
            {text.slice(hl.end, win.to)}
          </>
        ) : (
          text.slice(win.from, win.to)
        )}
      </div>
      {win.to < text.length && (
        <Button variant="ghost" size="xs" className="mt-2 text-muted-foreground" onClick={() => setRadius((r) => ({ ...r, after: r.after + 8_000 }))}>
          <ChevronDownIcon /> Show more below
        </Button>
      )}
      {citation && (
        <p className="sr-only" aria-live="polite">
          {`Opened ${citationLabel(citation)}, highlighted passage.`}
        </p>
      )}
    </div>
  );
}
