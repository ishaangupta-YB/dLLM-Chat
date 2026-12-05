"use client";
// The KB run as one Trace: a turn summary ("Explored 6 docs in 41s · 31 calls
// · 52k tok") that is open while the agent works and collapses when the
// answer is in (the reader's own open/close wins), with the span tree nested
// inside: decisions, code cells, primitive calls and llm_map fan-out. Spans
// deeper than three levels open in a Sheet.
import { memo, useMemo, useState } from "react";
import {
  BrainCircuitIcon,
  CircleAlertIcon,
  CodeIcon,
  GitBranchIcon,
  LayersIcon,
  ListTreeIcon,
  LoaderCircleIcon,
  SearchIcon,
  SplitIcon,
} from "lucide-react";
import { CodeBlock } from "@/components/ai-elements/code-block";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace";
import type { KbRunView } from "@/lib/kb/contracts";
import { decisionTitle, fanOutProgress, formatMs, primitiveTitle, turnSummary } from "./format";

type SpanEv = KbRunView["spans"][number];
type CellEv = KbRunView["cells"][number];
type PrimEv = KbRunView["primitives"][number];
type DecEv = KbRunView["decisions"][number];

const MAX_INLINE_DEPTH = 3;
const EARLY_GATES = new Set(["G0", "G1", "G2", "G3"]);

export function isRunLive(view: KbRunView) {
  return !["done", "aborted", "failed"].includes(view.state);
}

interface Tree {
  spans: Map<string | undefined, SpanEv[]>;
  cells: Map<string | undefined, CellEv[]>;
  prims: Map<string | undefined, PrimEv[]>;
}

function group<T extends { parentId?: string }>(list: T[], known: Set<string>) {
  const m = new Map<string | undefined, T[]>();
  for (const x of list) {
    // Orphans (parent not seen yet) attach to the root.
    const k = x.parentId && known.has(x.parentId) ? x.parentId : undefined;
    m.set(k, [...(m.get(k) ?? []), x]);
  }
  return m;
}

export function buildTree(view: KbRunView): Tree {
  const known = new Set(view.spans.map((s) => s.id));
  return { spans: group(view.spans, known), cells: group(view.cells, known), prims: group(view.primitives, known) };
}

function countNodes(tree: Tree, id: string | undefined): number {
  const kids = tree.spans.get(id) ?? [];
  return kids.length + (tree.cells.get(id)?.length ?? 0) + (tree.prims.get(id)?.length ?? 0) + kids.reduce((a, s) => a + countNodes(tree, s.id), 0);
}

/* ---------------------------------------------------------------- lines */

const DecisionLine = memo(function DecisionLine({ d }: { d: DecEv }) {
  return (
    <TraceLine data-testid="kb-decision">
      <TraceIcon>
        <SplitIcon />
      </TraceIcon>
      <TraceTitle title={d.reason}>{decisionTitle(d)}</TraceTitle>
      <TraceDescription>
        {d.gate} · {d.engine === "local" ? "local" : formatMs(d.ms)}
      </TraceDescription>
    </TraceLine>
  );
});

const PrimitiveLine = memo(function PrimitiveLine({ p }: { p: PrimEv }) {
  const status = p.status === "running" ? "running" : p.status === "error" ? "error" : undefined;
  return (
    <TraceLine status={status} data-testid="kb-primitive" data-status={p.status}>
      <TraceIcon>{p.status === "running" ? <LoaderCircleIcon className="animate-spin" /> : p.status === "error" ? <CircleAlertIcon /> : <SearchIcon />}</TraceIcon>
      <TraceTitle>{primitiveTitle(p)}</TraceTitle>
      {(p.summary || p.ms != null) && (
        <TraceDescription className="min-w-0 truncate">
          {[p.summary, p.ms != null ? formatMs(p.ms) : null].filter(Boolean).join(" · ")}
        </TraceDescription>
      )}
    </TraceLine>
  );
});

const CellLine = memo(function CellLine({ c }: { c: CellEv }) {
  const status = c.status === "running" ? "running" : c.status === "error" ? "error" : undefined;
  const title = c.status === "running" ? `Running code (turn ${c.turn})` : c.status === "error" ? `Code failed (turn ${c.turn})` : `Ran code (turn ${c.turn})`;
  return (
    <TraceCollapsible data-testid="kb-cell">
      <TraceCollapsibleTrigger>
        <TraceLine status={status}>
          <TraceIcon>
            <CodeIcon />
          </TraceIcon>
          <TraceTitle>{title}</TraceTitle>
          {c.ms != null && <TraceDescription>{formatMs(c.ms)}</TraceDescription>}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="flex flex-col gap-1.5 py-1.5 text-foreground">
        <CodeBlock code={c.code} language="javascript" className="text-xs [&_pre]:max-h-64 [&_pre]:p-2.5 [&_pre]:text-xs" />
        {(c.stdout || c.error) && (
          <pre
            className={
              c.error
                ? "max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-destructive/30 bg-destructive/5 p-2.5 font-mono text-destructive text-xs"
                : "max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-2.5 font-mono text-xs"
            }
          >
            {c.error ?? c.stdout}
          </pre>
        )}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
});

function spanIcon(kind: SpanEv["kind"]) {
  if (kind === "map") return <LayersIcon />;
  if (kind === "subagent") return <GitBranchIcon />;
  if (kind === "turn") return <BrainCircuitIcon />;
  return <ListTreeIcon />;
}

function SpanNode({ span, tree, depth }: { span: SpanEv; tree: Tree; depth: number }) {
  const running = span.status === "running";
  const [open, setOpen] = useState<boolean>();
  const fan = span.kind === "map" ? fanOutProgress(span.detail) : null;
  const status = running ? "running" : span.status === "error" ? "error" : undefined;
  const title = span.status === "error" && !/^failed/i.test(span.label) ? `Failed: ${span.label}` : span.label;
  const hasKids = countNodes(tree, span.id) > 0;

  const line = (
    <TraceLine status={status} data-testid="kb-span" data-kind={span.kind}>
      <TraceIcon>{spanIcon(span.kind)}</TraceIcon>
      <TraceTitle>{title}</TraceTitle>
      {span.depth > 0 && (
        <Badge variant="outline" className="h-4 shrink-0 rounded px-1 font-normal text-[10px] text-muted-foreground">
          depth {span.depth}
        </Badge>
      )}
      {span.detail && <TraceDescription className="min-w-0 truncate">{span.detail}</TraceDescription>}
    </TraceLine>
  );

  if (!hasKids && !fan) return line;

  // Beyond three levels the subtree opens in a sheet instead of nesting further.
  if (depth >= MAX_INLINE_DEPTH && hasKids) {
    return (
      <Sheet>
        <SheetTrigger className="flex w-full min-w-0 rounded-md text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/50 [&>[data-slot=trace-line]]:flex-1">
          {line}
        </SheetTrigger>
        <SheetContent side="right" className="w-full gap-0 sm:max-w-lg">
          <SheetHeader className="border-b">
            <SheetTitle>{span.label}</SheetTitle>
            <SheetDescription>{countNodes(tree, span.id)} nested steps</SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            <Trace>
              <Children tree={tree} id={span.id} depth={0} />
            </Trace>
          </div>
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <TraceCollapsible open={open ?? running} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent keepMounted>
        {fan && (
          <div className="flex items-center gap-2 px-1.5 py-1">
            <Progress value={(fan.done / fan.total) * 100} className="h-1.5 flex-1" aria-label={`${fan.done} of ${fan.total} slices done`} />
            <span className="text-muted-foreground text-xs tabular-nums">
              {fan.done}/{fan.total}
            </span>
          </div>
        )}
        <Trace>
          <Children tree={tree} id={span.id} depth={depth + 1} />
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

function Children({ tree, id, depth }: { tree: Tree; id: string; depth: number }) {
  return (
    <>
      {tree.cells.get(id)?.map((c) => <CellLine key={c.id} c={c} />)}
      {tree.prims.get(id)?.map((p) => <PrimitiveLine key={p.id} p={p} />)}
      {tree.spans.get(id)?.map((s) => <SpanNode key={s.id} span={s} tree={tree} depth={depth} />)}
    </>
  );
}

/* ------------------------------------------------------------------ turn */

export const KbTrace = memo(function KbTrace({ view, now }: { view: KbRunView; now?: number }) {
  const live = isRunLive(view);
  const answering = view.state === "answer" || view.state === "done";
  const [open, setOpen] = useState<boolean>();
  const tree = useMemo(() => buildTree(view), [view]);
  const early = view.decisions.filter((d) => EARLY_GATES.has(d.gate));
  const late = view.decisions.filter((d) => !EARLY_GATES.has(d.gate));
  const steps = view.spans.length + view.cells.length + view.primitives.length + view.decisions.length;
  const failed = view.state === "failed" || view.primitives.some((p) => p.status === "error");
  const summary = turnSummary(view, { running: live, now });
  const errors = view.primitives.filter((p) => p.status === "error").length + view.cells.filter((c) => c.status === "error").length;

  return (
    <Trace className="not-prose rounded-xl border bg-card/40 px-1.5 py-1" data-testid="kb-trace">
      <TraceCollapsible open={open ?? (live && !answering)} onOpenChange={setOpen}>
        <TraceCollapsibleTrigger aria-label={`${summary}. ${steps} steps`}>
          <TraceLine status={live ? "running" : view.state === "failed" ? "error" : undefined}>
            <TraceIcon>{live ? <LoaderCircleIcon className="animate-spin text-primary" /> : <ListTreeIcon />}</TraceIcon>
            <TraceTitle className="font-medium" data-testid="kb-trace-summary">
              {summary}
            </TraceTitle>
            {!live && errors > 0 && <TraceDescription>{errors} failed</TraceDescription>}
            {failed && !live && view.error && <span className="sr-only">Run failed: {view.error}</span>}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent keepMounted className="pb-1">
          {steps === 0 ? (
            <TraceLine status={live ? "running" : undefined}>
              <TraceIcon>
                <LoaderCircleIcon className={live ? "animate-spin" : undefined} />
              </TraceIcon>
              <TraceTitle>{live ? "Planning…" : "No steps recorded"}</TraceTitle>
            </TraceLine>
          ) : (
            <Trace>
              {early.map((d) => (
                <DecisionLine key={d.id} d={d} />
              ))}
              {tree.cells.get(undefined)?.map((c) => <CellLine key={c.id} c={c} />)}
              {tree.prims.get(undefined)?.map((p) => <PrimitiveLine key={p.id} p={p} />)}
              {tree.spans.get(undefined)?.map((s) => <SpanNode key={s.id} span={s} tree={tree} depth={1} />)}
              {late.map((d) => (
                <DecisionLine key={d.id} d={d} />
              ))}
            </Trace>
          )}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
});
