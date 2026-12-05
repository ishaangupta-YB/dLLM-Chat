"use client";
// KB parts of an assistant message (message.kb): the trace above the answer,
// approvals outside the trace, and below the answer the partial-answer
// marker, numbered sources with the evidence ledger, run inspector and budget
// meter, and the egress disclosure.
import { useEffect, useState } from "react";
import type { ChatMessage } from "@/lib/types";
import type { KbRunView } from "@/lib/kb/contracts";
import { useChatController } from "@/lib/chat/use-chat-controller";
import { useChatStore } from "@/lib/store/chat-store";
import { BudgetMeter } from "./budget-meter";
import { KbFootnotes } from "./citation-chip";
import { EgressDisclosure } from "./egress-disclosure";
import { EvidenceLedger } from "./evidence-ledger";
import { KbApproval } from "./kb-approval";
import { KbTrace, isRunLive } from "./kb-trace";
import { PartialAnswerBanner } from "./partial-answer-banner";
import { RunInspector } from "./run-inspector";

/** Re-render every second while the run is live (elapsed time in the summary). */
function useTicker(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

export function KbMessageHeader({ view }: { view: KbRunView }) {
  const live = isRunLive(view);
  const now = useTicker(live);
  return (
    <div className="flex flex-col gap-2">
      <KbTrace view={view} now={now} />
      {view.pendingApproval && <KbApproval request={view.pendingApproval} />}
    </div>
  );
}

export function KbMessageFooter({ message, isLast }: { message: ChatMessage; isLast: boolean }) {
  const view = message.kb!;
  const { send, regenerate } = useChatController();
  const busy = useChatStore((s) => s.streaming !== null);
  const live = isRunLive(view) && !!message.pending;
  if (live) return null;
  const tools = (
    <>
      <EvidenceLedger view={view} />
      <RunInspector view={view} />
      <BudgetMeter usage={view.usage} budgets={view.budgets} />
    </>
  );
  return (
    <div className="flex flex-col gap-2" data-testid="kb-message-footer">
      {!message.error && (
        <PartialAnswerBanner
          view={view}
          disabled={busy}
          onContinue={isLast ? () => void send("Continue from where you stopped.") : undefined}
          onRetry={isLast ? () => void regenerate(message.id) : undefined}
        />
      )}
      {view.citations.length ? (
        <KbFootnotes citations={view.citations}>{tools}</KbFootnotes>
      ) : (
        <div className="flex flex-wrap items-center gap-1">{tools}</div>
      )}
      <EgressDisclosure view={view} />
    </div>
  );
}
