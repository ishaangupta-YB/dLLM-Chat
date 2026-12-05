"use client";
// Human-in-the-loop for the KB agent, outside the trace: clarify questions
// (option chips + free text) and confirmations with an estimate (deep scan,
// over budget, sensitive text about to leave the device). Answering resolves
// the agent's pending promise (lib/kb/agent/use-kb-agent.ts).
import { useState, type FormEvent } from "react";
import { HelpCircleIcon, ShieldAlertIcon } from "lucide-react";
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
} from "@/components/ai-elements/confirmation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useKbAgent } from "@/lib/kb/agent/use-kb-agent";
import type { KbApprovalRequest } from "@/lib/kb/contracts";
import { formatCount, formatMs } from "./format";

export function estimateText(e: KbApprovalRequest["estimate"]): string {
  if (!e) return "";
  const bits: string[] = [];
  if (e.docs != null) bits.push(`${formatCount(e.docs)} document${e.docs === 1 ? "" : "s"}`);
  if (e.subcalls != null) bits.push(`about ${formatCount(e.subcalls)} model calls`);
  if (e.egressChars != null) bits.push(`about ${formatCount(e.egressChars)} characters sent`);
  if (e.seconds != null) bits.push(`about ${formatMs(e.seconds * 1000)}`);
  return bits.join(" · ");
}

export function KbApproval({ request }: { request: KbApprovalRequest }) {
  const { respond, isLive } = useKbAgent();
  const live = isLive(request.id);
  if (request.kind === "clarify") return <ClarifyCard request={request} live={live} onAnswer={(text) => respond({ id: request.id, type: "answer", text })} />;

  const estimate = estimateText(request.estimate);
  const sensitive = request.kind === "sensitive-egress";
  return (
    <Confirmation approval={{ id: request.id }} state="approval-requested" data-testid="kb-approval" data-kind={request.kind} className="rounded-xl">
      <ShieldAlertIcon className="size-4" />
      <ConfirmationTitle className="flex flex-col gap-1">
        <span className="font-medium text-foreground">{request.title}</span>
        {request.detail && <span>{request.detail}</span>}
        {estimate && <span className="text-xs tabular-nums">{estimate}</span>}
        {!live && <span className="text-xs">This request expired when the run ended. Ask again to continue.</span>}
      </ConfirmationTitle>
      <ConfirmationRequest>
        {live && (
          <ConfirmationActions className="flex-wrap">
            <ConfirmationAction variant="outline" onClick={() => respond({ id: request.id, type: "denied", reason: "User declined" })}>
              {sensitive ? "Don't send" : "Not now"}
            </ConfirmationAction>
            {sensitive && (
              <ConfirmationAction variant="outline" onClick={() => respond({ id: request.id, type: "redact" })}>
                Redact and send
              </ConfirmationAction>
            )}
            {sensitive && (
              <ConfirmationAction variant="outline" onClick={() => respond({ id: request.id, type: "approved", scope: "chat" })}>
                Allow for this chat
              </ConfirmationAction>
            )}
            <ConfirmationAction onClick={() => respond({ id: request.id, type: "approved", scope: "once" })}>
              {request.kind === "over-budget" ? "Continue" : request.kind === "deep-scan" ? "Run deep scan" : "Allow once"}
            </ConfirmationAction>
          </ConfirmationActions>
        )}
      </ConfirmationRequest>
    </Confirmation>
  );
}

function ClarifyCard({ request, live, onAnswer }: { request: KbApprovalRequest; live: boolean; onAnswer: (text: string) => void }) {
  const [text, setText] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim()) onAnswer(text.trim());
  };
  return (
    <div role="group" aria-label={request.title} data-testid="kb-approval" data-kind="clarify" className="flex flex-col gap-2.5 rounded-xl border bg-card/60 p-3">
      <p className="flex items-start gap-2 text-sm">
        <HelpCircleIcon className="mt-0.5 size-4 shrink-0 text-primary" />
        <span className="flex flex-col gap-0.5">
          <span className="font-medium">{request.title}</span>
          {request.detail && <span className="text-muted-foreground">{request.detail}</span>}
        </span>
      </p>
      {live ? (
        <>
          {request.options?.length ? (
            <div className="flex flex-wrap gap-1.5">
              {request.options.map((o) => (
                <Button key={o} type="button" size="sm" variant="outline" className="h-7 rounded-full text-xs" onClick={() => onAnswer(o)}>
                  {o}
                </Button>
              ))}
            </div>
          ) : null}
          <form onSubmit={submit} className="flex gap-2">
            <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Or type your answer…" aria-label="Your answer" className="h-8 text-sm" />
            <Button type="submit" size="sm" disabled={!text.trim()}>
              Answer
            </Button>
          </form>
        </>
      ) : (
        <p className="text-muted-foreground text-xs">This question expired when the run ended. Ask again to continue.</p>
      )}
    </div>
  );
}
