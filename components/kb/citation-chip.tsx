"use client";
// Span citation chips. The answer text carries markers like [c3]; they are
// rewritten to "#kb-cite-3" links (format.ts) and this file renders each as a
// real button: hover or keyboard focus shows the quote, click opens the
// document viewer on the highlighted span. Verdicts are text badges, never
// colour alone.
import { createContext, memo, useCallback, useContext, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { FileTextIcon, ScanSearchIcon } from "lucide-react";
import { MessageResponse } from "@/components/ai-elements/message";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import type { KbCitation, Verdict } from "@/lib/kb/contracts";
import { useKbUiStore } from "@/lib/kb/ui-store";
import { cn } from "@/lib/utils";
import {
  CITE_HREF_PREFIX,
  TIER_LABEL,
  VERDICT_LABEL,
  citationLabel,
  citationsToMarkdown,
  groupCitationsByDoc,
  locatorLabel,
  verdictTone,
} from "./format";

interface CiteContextValue {
  citations: KbCitation[];
}

const CiteContext = createContext<CiteContextValue>({ citations: [] });

export function openCitation(citations: KbCitation[], n: number) {
  const sorted = [...citations].sort((a, b) => a.n - b.n);
  const index = sorted.findIndex((c) => c.n === n);
  const c = sorted[index];
  if (!c) return;
  useKbUiStore.getState().openViewer({ docId: c.docId, docName: c.docName, citations: sorted, index });
}

export function VerdictBadge({ verdict, className }: { verdict: Verdict; className?: string }) {
  const tone = verdictTone(verdict);
  return (
    <Badge
      variant="outline"
      data-verdict={verdict}
      className={cn(
        "h-5 rounded-full px-1.5 font-normal text-[11px]",
        tone === "ok" && "border-emerald-500/40 text-emerald-700 dark:text-emerald-400",
        tone === "warn" && "border-amber-500/40 text-amber-700 dark:text-amber-400",
        tone === "bad" && "border-destructive/40 text-destructive",
        tone === "muted" && "text-muted-foreground",
        className,
      )}
    >
      {VERDICT_LABEL[verdict]}
    </Badge>
  );
}

export function TierBadge({ tier }: { tier: KbCitation["tier"] }) {
  return (
    <Badge variant="outline" className="h-5 rounded-full px-1.5 font-normal text-[11px] text-muted-foreground">
      {TIER_LABEL[tier]}
    </Badge>
  );
}

/** Touch-first devices have no hover: a tap must open the viewer only, not a card. */
function isCoarsePointer() {
  return typeof window !== "undefined" && window.matchMedia("(pointer: coarse), (hover: none)").matches;
}

/** One citation chip with its hover card. */
export const CitationChip = memo(function CitationChip({
  citation,
  citations,
}: {
  citation: KbCitation;
  citations: KbCitation[];
}) {
  const active = useKbUiStore((s) => {
    const v = s.viewer;
    return !!v && v.index >= 0 && v.citations[v.index]?.n === citation.n && v.citations[v.index]?.docId === citation.docId;
  });
  const label = citationLabel(citation);
  const loc = locatorLabel(citation.locator);
  const contentId = `kb-cite-card-${citation.n}`;
  const [cardOpen, setCardOpen] = useState(false);
  const onCardOpenChange = useCallback((next: boolean) => {
    // A tap focuses the button, which would open the card behind the viewer.
    setCardOpen(next && !isCoarsePointer());
  }, []);
  const onOpen = () => {
    if (isCoarsePointer()) setCardOpen(false);
    openCitation(citations, citation.n);
  };
  return (
    <HoverCard openDelay={120} closeDelay={100} open={cardOpen} onOpenChange={onCardOpenChange}>
      <HoverCardTrigger asChild>
        <Button
          type="button"
          size="xs"
          variant="secondary"
          data-testid="kb-citation-chip"
          data-n={citation.n}
          aria-label={label}
          aria-current={active ? "true" : undefined}
          onClick={onOpen}
          className={cn(
            "mx-0.5 h-5 min-w-5 -translate-y-px rounded-md px-1 align-baseline font-medium text-[11px] tabular-nums leading-none",
            "text-muted-foreground hover:text-foreground aria-[current=true]:bg-primary/15 aria-[current=true]:text-primary",
            (citation.verdict === "unsupported" || citation.verdict === "contradicted" || citation.tier === "none") &&
              "line-through decoration-destructive/60",
          )}
        >
          {citation.n}
        </Button>
      </HoverCardTrigger>
      <HoverCardContent id={contentId} side="top" align="start" className="w-[min(22rem,calc(100vw-2rem))] p-3" data-testid="kb-citation-card">
        <div className="flex min-w-0 items-start gap-2">
          <FileTextIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium text-sm">{citation.docName}</p>
            {loc && <p className="text-muted-foreground text-xs">{loc}</p>}
          </div>
        </div>
        <blockquote className="mt-2 max-h-40 overflow-y-auto border-l-2 pl-2.5 text-[13px] text-foreground/90 leading-relaxed">
          <mark className="rounded-sm bg-amber-200/60 px-0.5 text-inherit dark:bg-amber-400/25">{citation.quote}</mark>
        </blockquote>
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <VerdictBadge verdict={citation.verdict} />
          <TierBadge tier={citation.tier} />
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="ml-auto"
            onClick={() => openCitation(citations, citation.n)}
          >
            <ScanSearchIcon /> Open in viewer
          </Button>
        </div>
      </HoverCardContent>
    </HoverCard>
  );
});

/** Markdown `a` override: citation links become chips, other links render normally. */
function KbLink({ href, children, ...props }: ComponentProps<"a"> & { node?: unknown }) {
  const { citations } = useContext(CiteContext);
  if (href?.startsWith(CITE_HREF_PREFIX)) {
    const n = Number(href.slice(CITE_HREF_PREFIX.length));
    const c = citations.find((x) => x.n === n);
    if (c) return <CitationChip citation={c} citations={citations} />;
    return <span className="text-muted-foreground">[{n}]</span>;
  }
  // Answers render no raw HTML; outside links open safely in a new tab.
  const rest = { ...props };
  delete rest.node;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline underline-offset-2" {...rest}>
      {children}
    </a>
  );
}

const KB_COMPONENTS = { a: KbLink };

/** Answer markdown with citation chips. While streaming, markers show as plain "[n]". */
export const KbAnswer = memo(function KbAnswer({
  text,
  citations,
  streaming,
}: {
  text: string;
  citations: KbCitation[];
  streaming: boolean;
}) {
  const md = useMemo(() => citationsToMarkdown(text, citations, { streaming }), [text, citations, streaming]);
  const value = useMemo(() => ({ citations }), [citations]);
  return (
    <CiteContext.Provider value={value}>
      <MessageResponse
        // Remount when the citations change so the link renderer sees them
        // (MessageResponse only re-renders on new text).
        key={citations.map((c) => c.n).join(",")}
        components={KB_COMPONENTS}
        isAnimating={streaming}
        caret={streaming ? "block" : undefined}
      >
        {md}
      </MessageResponse>
    </CiteContext.Provider>
  );
});

/** Numbered footnotes grouped by document. */
export function KbFootnotes({ citations, children }: { citations: KbCitation[]; children?: ReactNode }) {
  const groups = useMemo(() => groupCitationsByDoc(citations), [citations]);
  if (!citations.length) return null;
  return (
    <section aria-label="Sources" data-testid="kb-footnotes" className="flex flex-col gap-1.5 rounded-xl border bg-card/40 px-3 py-2.5 text-[13px]">
      <div className="flex items-center gap-2 text-muted-foreground text-xs">
        <span className="font-medium">
          Used {groups.length} document{groups.length === 1 ? "" : "s"}
        </span>
        <span className="ml-auto flex items-center gap-1">{children}</span>
      </div>
      <ol className="flex flex-col gap-1">
        {groups.map((g) => (
          <li key={g.docId} className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <FileTextIcon aria-hidden className="size-3.5 shrink-0 translate-y-0.5 text-muted-foreground" />
            <span className="min-w-0 truncate font-medium">{g.docName}</span>
            {g.items.map((c) => (
              <button
                key={c.n}
                type="button"
                onClick={() => openCitation(citations, c.n)}
                aria-label={citationLabel(c)}
                className="rounded px-1 text-muted-foreground text-xs tabular-nums outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                [{c.n}]{locatorLabel(c.locator) ? ` ${locatorLabel(c.locator)}` : ""}
              </button>
            ))}
          </li>
        ))}
      </ol>
    </section>
  );
}
