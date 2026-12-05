"use client";
// Marker under a partial, abstained or stopped KB answer, with Continue and
// Retry. Collected citations stay clickable above it.
import { AlertCircleIcon, PlayIcon, RefreshCwIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { KbRunView } from "@/lib/kb/contracts";

export function partialReason(view: Pick<KbRunView, "status" | "stoppedBy" | "unanswered">): string | null {
  const s = view.stoppedBy;
  if (view.status === "abstained") return "No answer: the documents in scope do not say.";
  if (view.status === "refused") return "The agent declined to answer this question.";
  if (view.status !== "partial" && !(s && s !== "done" && s !== "error")) return null;
  if (s === "user-abort") return "Partial answer: you stopped the run.";
  if (s?.startsWith("budget:")) {
    const what: Record<string, string> = {
      turns: "turn",
      depth: "depth",
      subcalls: "sub-call",
      decisions: "decision",
      egress: "text-sent",
      wallclock: "time",
      tokens: "token",
    };
    return `Partial answer: stopped at the ${what[s.slice(7)] ?? s.slice(7)} budget.`;
  }
  if (s?.startsWith("stuck:")) return "Partial answer: the agent stopped making progress.";
  return "Partial answer.";
}

export function PartialAnswerBanner({
  view,
  disabled,
  onContinue,
  onRetry,
}: {
  view: KbRunView;
  disabled?: boolean;
  onContinue?: () => void;
  onRetry?: () => void;
}) {
  const reason = partialReason(view);
  if (!reason) return null;
  return (
    <div role="status" data-testid="kb-partial" className="flex flex-col gap-2 rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2.5 text-sm sm:flex-row sm:items-center">
      <div className="flex flex-1 items-start gap-2">
        <AlertCircleIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="flex flex-col gap-0.5">
          <span>{reason}</span>
          {view.unanswered?.length ? (
            <span className="text-muted-foreground text-xs">Not answered: {view.unanswered.join("; ")}</span>
          ) : null}
        </div>
      </div>
      <div className="flex shrink-0 gap-1.5">
        {onContinue && view.status === "partial" && (
          <Button size="sm" variant="outline" disabled={disabled} onClick={onContinue}>
            <PlayIcon className="size-3.5" /> Continue
          </Button>
        )}
        {onRetry && (
          <Button size="sm" variant="outline" disabled={disabled} onClick={onRetry}>
            <RefreshCwIcon className="size-3.5" /> Retry
          </Button>
        )}
      </div>
    </div>
  );
}
