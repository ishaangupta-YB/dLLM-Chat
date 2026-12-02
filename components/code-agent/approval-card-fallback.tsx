"use client";

// TEMPORARY stand-in for components/computer/approval-card.tsx (workstream
// 2C), with the same props. The coordinator swaps the import in
// components/code-agent/code-chat.tsx once 2C's card is merged, then deletes
// this file.
import { CheckIcon, ShieldAlertIcon, XIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { PendingApproval } from "@/lib/types";
import { cn } from "@/lib/utils";

const RISK_STYLE: Record<PendingApproval["risk"], string> = {
  low: "border-border/80",
  medium: "border-amber-500/40",
  high: "border-destructive/50",
};

const STATUS_TEXT: Record<PendingApproval["status"], string> = {
  pending: "Waiting for you",
  approved: "Approved",
  declined: "Declined",
  expired: "Expired",
};

export function ApprovalCard({
  approval,
  onDecide,
  disabled,
}: {
  approval: PendingApproval;
  onDecide: (approved: boolean) => void;
  disabled?: boolean;
}) {
  const pending = approval.status === "pending";
  return (
    <div
      role="group"
      aria-label={`Approval needed: ${approval.title}`}
      data-testid="approval-card"
      data-status={approval.status}
      className={cn("flex flex-col gap-2 rounded-xl border bg-card px-3 py-2.5 text-sm", RISK_STYLE[approval.risk])}
    >
      <div className="flex items-start gap-2">
        <ShieldAlertIcon className={cn("mt-0.5 size-4 shrink-0", approval.risk === "low" ? "text-muted-foreground" : "text-amber-600 dark:text-amber-400")} />
        <div className="min-w-0 flex-1">
          <div className="font-medium leading-snug break-words">{approval.title}</div>
          {approval.detail && (
            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11.5px] text-muted-foreground">{approval.detail}</pre>
          )}
        </div>
        <Badge variant="secondary" className="h-5 shrink-0 rounded-full px-2 text-[10px] capitalize">
          {approval.risk} risk
        </Badge>
      </div>
      {approval.screenshot && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={approval.screenshot} alt="Screenshot of the action" className="max-h-48 rounded-lg border object-contain" />
      )}
      {pending ? (
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" className="h-7 gap-1 text-xs" disabled={disabled} onClick={() => onDecide(false)}>
            <XIcon className="size-3.5" /> Decline
          </Button>
          <Button size="sm" className="h-7 gap-1 text-xs" disabled={disabled} onClick={() => onDecide(true)}>
            <CheckIcon className="size-3.5" /> Approve
          </Button>
        </div>
      ) : (
        <div className="text-muted-foreground text-xs">{STATUS_TEXT[approval.status]}</div>
      )}
    </div>
  );
}
