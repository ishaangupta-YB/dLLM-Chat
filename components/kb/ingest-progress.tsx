"use client";
// Per-document ingest status: a text badge (never colour alone) plus a
// progress bar while parsing, OCR, indexing or embedding.
import { CheckIcon, CircleAlertIcon, LoaderCircleIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import type { DocStatus, IngestProgress } from "@/lib/kb/contracts";
import { cn } from "@/lib/utils";

export const STATUS_LABEL: Record<DocStatus, string> = {
  queued: "Queued",
  parsing: "Reading",
  ocr: "Recognizing text",
  indexing: "Indexing",
  embedding: "Embedding",
  ready: "Ready",
  error: "Failed",
};

/** "Reading 3/20" or "Recognizing text 40%". */
export function progressLabel(status: DocStatus, p?: Pick<IngestProgress, "done" | "total">): string {
  const base = STATUS_LABEL[status];
  if (!p || !p.total || status === "ready" || status === "error") return base;
  return p.total > 1 ? `${base} ${Math.min(p.done, p.total)}/${p.total}` : base;
}

export function IngestStatus({ status, progress, error }: { status: DocStatus; progress?: IngestProgress; error?: string }) {
  const busy = status !== "ready" && status !== "error";
  const label = progressLabel(status, progress);
  const pct = progress?.total ? Math.round((Math.min(progress.done, progress.total) / progress.total) * 100) : undefined;
  return (
    <span className="flex min-w-0 items-center gap-1.5" data-testid="kb-doc-status" data-status={status}>
      <Badge
        variant="outline"
        title={status === "error" ? error : progress?.message}
        className={cn(
          "h-5 shrink-0 gap-1 rounded-full px-1.5 font-normal text-[11px]",
          status === "ready" && "border-emerald-500/40 text-emerald-700 dark:text-emerald-400",
          status === "error" && "border-destructive/40 text-destructive",
          busy && "text-muted-foreground",
        )}
      >
        {busy ? <LoaderCircleIcon className="animate-spin" /> : status === "ready" ? <CheckIcon /> : <CircleAlertIcon />}
        {label}
      </Badge>
      {busy && pct != null && <Progress value={pct} className="h-1 w-14 shrink-0" aria-label={`${label}, ${pct}%`} />}
    </span>
  );
}
