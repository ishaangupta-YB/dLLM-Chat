"use client";
// Run inspector: the whole KB run as a flat timeline with duration bars
// (a waterfall by step order), filterable by kind and searchable.
import { useMemo, useState } from "react";
import { ActivityIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import type { KbRunView } from "@/lib/kb/contracts";
import { cn } from "@/lib/utils";
import { decisionTitle, formatMs, primitiveTitle, turnSummary } from "./format";

export type InspectorKind = "span" | "decision" | "cell" | "call";

export interface InspectorRow {
  id: string;
  kind: InspectorKind;
  title: string;
  detail?: string;
  depth: number;
  ms?: number;
  status: "running" | "done" | "error";
}

/** Flatten the run into rows: spans in tree order with their cells and calls, then decisions. */
export function inspectorRows(view: KbRunView): InspectorRow[] {
  const rows: InspectorRow[] = [];
  const known = new Set(view.spans.map((s) => s.id));
  const parentOf = (p?: string) => (p && known.has(p) ? p : undefined);
  const visit = (parent: string | undefined, depth: number) => {
    for (const c of view.cells.filter((x) => parentOf(x.parentId) === parent))
      rows.push({ id: c.id, kind: "cell", title: `Code, turn ${c.turn}`, detail: c.error ?? c.stdout?.slice(0, 120), depth, ms: c.ms, status: c.status });
    for (const p of view.primitives.filter((x) => parentOf(x.parentId) === parent))
      rows.push({ id: p.id, kind: "call", title: primitiveTitle(p), detail: p.summary, depth, ms: p.ms, status: p.status });
    for (const s of view.spans.filter((x) => parentOf(x.parentId) === parent)) {
      rows.push({ id: s.id, kind: "span", title: s.label, detail: s.detail, depth, status: s.status });
      visit(s.id, depth + 1);
    }
  };
  for (const d of view.decisions) rows.push({ id: d.id, kind: "decision", title: decisionTitle(d), detail: `${d.gate} · ${d.engine}${d.reason ? ` · ${d.reason}` : ""}`, depth: 0, ms: d.ms, status: "done" });
  visit(undefined, 0);
  return rows;
}

const FILTERS: { id: InspectorKind | "all" | "error"; label: string }[] = [
  { id: "all", label: "All" },
  { id: "span", label: "Spans" },
  { id: "decision", label: "Decisions" },
  { id: "cell", label: "Code" },
  { id: "call", label: "Calls" },
  { id: "error", label: "Errors" },
];

export function RunInspector({ view, trigger }: { view: KbRunView; trigger?: React.ReactNode }) {
  const [filter, setFilter] = useState<(typeof FILTERS)[number]["id"]>("all");
  const [q, setQ] = useState("");
  const all = useMemo(() => inspectorRows(view), [view]);
  const maxMs = Math.max(1, ...all.map((r) => r.ms ?? 0));
  const rows = all.filter(
    (r) =>
      (filter === "all" || (filter === "error" ? r.status === "error" : r.kind === filter)) &&
      (!q || `${r.title} ${r.detail ?? ""}`.toLowerCase().includes(q.toLowerCase())),
  );
  return (
    <Sheet>
      <SheetTrigger asChild>
        {trigger ?? (
          <Button type="button" variant="ghost" size="xs" className="text-muted-foreground" data-testid="kb-open-inspector">
            <ActivityIcon /> Inspect run
          </Button>
        )}
      </SheetTrigger>
      <SheetContent side="right" className="w-full gap-0 p-0 sm:max-w-2xl" data-testid="kb-inspector">
        <SheetHeader className="border-b pr-12">
          <SheetTitle>Run inspector</SheetTitle>
          <SheetDescription>
            {turnSummary(view)}
            {view.model ? ` · ${view.model}` : ""}
            {view.stoppedBy ? ` · stopped: ${view.stoppedBy}` : ""}
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-wrap items-center gap-1.5 border-b px-4 py-2">
          <div role="radiogroup" aria-label="Filter steps" className="flex flex-wrap gap-1">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                role="radio"
                aria-checked={filter === f.id}
                onClick={() => setFilter(f.id)}
                className={cn(
                  "h-7 rounded-full border px-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                  filter === f.id ? "border-primary/40 bg-primary/10 text-foreground" : "text-muted-foreground hover:bg-accent",
                )}
              >
                {f.label}
              </button>
            ))}
          </div>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search steps" aria-label="Search steps" className="ml-auto h-7 w-40 text-xs" />
        </div>
        <ol className="min-h-0 flex-1 overflow-y-auto p-2" aria-label="Run steps">
          {rows.length === 0 && <li className="p-4 text-muted-foreground text-sm">No steps match.</li>}
          {rows.map((r) => (
            <li key={`${r.kind}-${r.id}`} className="grid grid-cols-[minmax(0,1fr)_8rem] items-center gap-3 rounded-md px-2 py-1 text-xs hover:bg-accent/40">
              <div className="flex min-w-0 items-center gap-1.5" style={{ paddingLeft: r.depth * 14 }}>
                <Badge variant="outline" className="h-4 shrink-0 rounded px-1 font-normal text-[10px] text-muted-foreground">
                  {r.kind}
                </Badge>
                <span className={cn("min-w-0 truncate", r.status === "error" && "text-destructive")} title={r.detail}>
                  {r.status === "error" ? "Failed: " : r.status === "running" ? "Running: " : ""}
                  {r.title}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                  {r.ms != null && (
                    <div
                      className={cn("h-full rounded-full", r.status === "error" ? "bg-destructive/70" : "bg-primary/60")}
                      style={{ width: `${Math.max(2, (r.ms / maxMs) * 100)}%` }}
                    />
                  )}
                </div>
                <span className="w-11 text-right text-muted-foreground tabular-nums">{r.ms != null ? formatMs(r.ms) : ""}</span>
              </div>
            </li>
          ))}
        </ol>
      </SheetContent>
    </Sheet>
  );
}
