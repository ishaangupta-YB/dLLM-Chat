"use client";
// Privacy ledger for one answer: "Sent to Mercury: 3 snippets, 1,240
// characters from 2 documents", expandable to every send (purpose, size,
// documents). Shown under every KB answer, also when nothing left the device.
import { useMemo, useState } from "react";
import { ChevronDownIcon, ShieldCheckIcon, UploadIcon } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type { KbRunView } from "@/lib/kb/contracts";
import { useKbUiStore } from "@/lib/kb/ui-store";
import { cn } from "@/lib/utils";
import { egressSummary, formatCount } from "./format";

export function EgressDisclosure({ view }: { view: KbRunView }) {
  const [open, setOpen] = useState(false);
  const docs = useKbUiStore((s) => s.docs);
  const names = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of docs) m.set(d.id, d.name);
    for (const c of view.citations) m.set(c.docId, c.docName);
    return m;
  }, [docs, view.citations]);
  const sends = view.egress.filter((e) => e.chars > 0);
  const summary = egressSummary(view);
  const Icon = sends.length ? UploadIcon : ShieldCheckIcon;

  if (!sends.length) {
    return (
      <p className="flex items-center gap-1.5 text-muted-foreground text-xs" data-testid="kb-egress">
        <Icon className="size-3.5" /> {summary}
      </p>
    );
  }
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-testid="kb-egress">
      <CollapsibleTrigger className="group flex items-center gap-1.5 rounded text-left text-muted-foreground text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
        <Icon className="size-3.5 shrink-0" />
        <span>{summary}</span>
        <ChevronDownIcon className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-180")} />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="mt-1.5 flex max-h-60 flex-col gap-1 overflow-y-auto rounded-lg border bg-card/40 p-2 text-xs" data-testid="kb-egress-list">
          {sends.map((e, i) => (
            <li key={`${e.at}-${i}`} className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">{e.purpose || "Model call"}</span>
              <span className="text-muted-foreground tabular-nums">{formatCount(e.chars)} chars</span>
              {e.docIds.length > 0 && (
                <span className="min-w-0 truncate text-muted-foreground">
                  from {e.docIds.map((d) => names.get(d) ?? "a document").join(", ")}
                </span>
              )}
              <time className="ml-auto text-muted-foreground tabular-nums" dateTime={new Date(e.at).toISOString()}>
                {new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
              </time>
            </li>
          ))}
        </ul>
        <p className="mt-1.5 text-[11px] text-muted-foreground/80">
          The model provider may keep request logs. Change what may leave this device per collection in the library.
        </p>
      </CollapsibleContent>
    </Collapsible>
  );
}
