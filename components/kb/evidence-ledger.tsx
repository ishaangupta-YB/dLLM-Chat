"use client";
// Evidence ledger: every claim the agent made, the spans it rests on and the
// verification verdict of each cited span. Opens the viewer on any span.
import { useMemo } from "react";
import { ScaleIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import type { EvidenceEntry, KbCitation, KbRunView } from "@/lib/kb/contracts";
import { useKbUiStore } from "@/lib/kb/ui-store";
import { TierBadge, VerdictBadge, openCitation } from "./citation-chip";
import { locatorLabel } from "./format";

export function groupEvidence(evidence: EvidenceEntry[]): { claim: string; entries: EvidenceEntry[] }[] {
  const m = new Map<string, EvidenceEntry[]>();
  for (const e of evidence) {
    const k = e.claim?.trim() || "";
    m.set(k, [...(m.get(k) ?? []), e]);
  }
  return [...m.entries()].map(([claim, entries]) => ({ claim, entries })).sort((a, b) => (a.claim ? 0 : 1) - (b.claim ? 0 : 1));
}

function citationFor(e: EvidenceEntry, citations: KbCitation[]) {
  return citations.find((c) => c.docId === e.docId && c.start < e.end && e.start < c.end);
}

export function EvidenceLedger({ view }: { view: KbRunView }) {
  const docs = useKbUiStore((s) => s.docs);
  const names = useMemo(() => {
    const m = new Map<string, string>();
    for (const d of docs) m.set(d.id, d.name);
    for (const c of view.citations) m.set(c.docId, c.docName);
    return m;
  }, [docs, view.citations]);
  const groups = useMemo(() => groupEvidence(view.evidence), [view.evidence]);
  const count = view.evidence.length + view.citations.length;
  if (!count) return null;

  const openEvidence = (e: EvidenceEntry) => {
    const cited = citationFor(e, view.citations);
    if (cited) return openCitation(view.citations, cited.n);
    const docName = names.get(e.docId) ?? "Document";
    useKbUiStore.getState().openViewer({
      docId: e.docId,
      docName,
      index: 0,
      citations: [
        { n: 0, docId: e.docId, docName, start: e.start, end: e.end, quote: e.quote, quoteHash: "", locator: {}, tier: "exact", verdict: "unverified" },
      ],
    });
  };

  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button type="button" variant="ghost" size="xs" className="text-muted-foreground" data-testid="kb-open-ledger">
          <ScaleIcon /> Evidence
        </Button>
      </SheetTrigger>
      <SheetContent side="right" className="w-full gap-0 p-0 sm:max-w-lg" data-testid="kb-ledger">
        <SheetHeader className="border-b pr-12">
          <SheetTitle>Evidence ledger</SheetTitle>
          <SheetDescription>
            {view.evidence.length} passage{view.evidence.length === 1 ? "" : "s"} collected, {view.citations.length} cited in the answer.
          </SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
          {view.citations.length > 0 && (
            <section className="flex flex-col gap-2">
              <h3 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">Cited in the answer</h3>
              <ol className="flex flex-col gap-2">
                {view.citations.map((c) => (
                  <li key={c.n} className="rounded-lg border bg-card/50 p-2.5">
                    <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="font-semibold tabular-nums">[{c.n}]</span>
                      <span className="min-w-0 truncate font-medium">{c.docName}</span>
                      <span className="text-muted-foreground">{locatorLabel(c.locator)}</span>
                      <span className="ml-auto flex gap-1">
                        <VerdictBadge verdict={c.verdict} />
                        <TierBadge tier={c.tier} />
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => openCitation(view.citations, c.n)}
                      className="w-full rounded text-left text-[13px] leading-relaxed outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/50"
                    >
                      <mark className="rounded-sm bg-amber-200/50 px-0.5 text-inherit dark:bg-amber-400/20">{c.quote}</mark>
                    </button>
                  </li>
                ))}
              </ol>
            </section>
          )}
          {groups.map((g) => (
            <section key={g.claim || "_"} className="flex flex-col gap-2">
              <h3 className="font-medium text-sm">{g.claim || "Other passages read"}</h3>
              <ul className="flex flex-col gap-1.5 border-l pl-3">
                {g.entries.map((e) => {
                  const cited = citationFor(e, view.citations);
                  return (
                    <li key={e.eid} className="text-[13px]">
                      <button
                        type="button"
                        onClick={() => openEvidence(e)}
                        className="w-full rounded text-left leading-relaxed outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/50"
                      >
                        “{e.quote}”
                      </button>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
                        <span>{names.get(e.docId) ?? "Document"}</span>
                        <span>· step {e.foundAtStep}</span>
                        {cited ? <VerdictBadge verdict={cited.verdict} /> : <span>· not cited</span>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      </SheetContent>
    </Sheet>
  );
}
