'use client';
// Human-in-the-loop card for a step the agent must not take on its own
// (submit a form, pay, sign in, allow a host). Built on the AI Elements
// Confirmation primitives. Imported by Code mode too (workstream 2A):
//   import { ApprovalCard } from '@/components/computer/approval-card';
import { useId, useState } from 'react';
import { CheckIcon, ClockIcon, ShieldAlertIcon, ShieldCheckIcon, ShieldIcon, XIcon } from 'lucide-react';
import {
  Confirmation,
  ConfirmationAccepted,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRejected,
  ConfirmationRequest,
} from '@/components/ai-elements/confirmation';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import type { PendingApproval } from '@/lib/types';
import { cn } from '@/lib/utils';

export interface ApprovalCardProps {
  approval: PendingApproval;
  onDecide: (approved: boolean) => void;
  disabled?: boolean;
  /** Shown on expired cards: ask the agent to request the step again. */
  onAskAgain?: () => void;
  className?: string;
}

const RISK: Record<PendingApproval['risk'], { label: string; className: string; icon: typeof ShieldIcon }> = {
  high: { label: 'High risk', className: 'border-destructive/30 bg-destructive/10 text-destructive', icon: ShieldAlertIcon },
  medium: { label: 'Medium risk', className: 'border-primary/30 bg-primary/10 text-primary', icon: ShieldIcon },
  low: { label: 'Low risk', className: 'border-border bg-muted text-muted-foreground', icon: ShieldCheckIcon },
};

export function ApprovalCard({ approval, onDecide, disabled, onAskAgain, className }: ApprovalCardProps) {
  const titleId = useId();
  const detailId = useId();
  const [zoom, setZoom] = useState(false);
  const risk = RISK[approval.risk] ?? RISK.low;
  const pending = approval.status === 'pending';
  const expired = approval.status === 'expired';

  // Map onto the Confirmation states: pending -> requested, decided -> responded.
  const state = pending ? 'approval-requested' : 'approval-responded';
  const decision = pending || expired ? { id: approval.id } : { id: approval.id, approved: approval.status === 'approved' };

  return (
    <Confirmation
      approval={decision}
      state={state}
      role="group"
      aria-labelledby={titleId}
      aria-describedby={detailId}
      data-testid="approval-card"
      data-status={approval.status}
      className={cn(
        'gap-3 rounded-xl bg-card px-4 py-3.5 shadow-xs',
        pending && approval.risk === 'high' && 'border-destructive/35',
        pending && approval.risk !== 'high' && 'border-primary/35',
        !pending && 'bg-card/60',
        className,
      )}
    >
      <div className="col-span-full flex min-w-0 items-start gap-3">
        <span
          className={cn(
            'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border',
            pending ? risk.className : 'border-border bg-background text-muted-foreground',
          )}
        >
          <risk.icon className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p id={titleId} className="font-medium text-sm text-foreground">
              {approval.title}
            </p>
            <Badge variant="outline" className={cn('h-5 rounded-full px-1.5 text-[10px] font-medium', risk.className)}>
              {risk.label}
            </Badge>
          </div>
          <p id={detailId} className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-muted-foreground">
            {approval.detail || 'The agent wants to take this step.'}
          </p>
        </div>
      </div>

      {approval.screenshot && (
        <button
          type="button"
          onClick={() => setZoom(true)}
          className="col-span-full ml-10 block w-fit overflow-hidden rounded-lg border bg-muted outline-none transition-colors hover:border-primary/40 focus-visible:ring-2 focus-visible:ring-ring/50"
          aria-label="Enlarge screenshot"
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- data URL from the sandbox */}
          <img src={approval.screenshot} alt={`Screenshot: ${approval.title}`} className="block max-h-40 w-auto max-w-full" />
        </button>
      )}

      <ConfirmationRequest>
        <ConfirmationActions className="col-span-full">
          <ConfirmationAction variant="outline" disabled={disabled} onClick={() => onDecide(false)}>
            <XIcon className="size-3.5" /> Decline
          </ConfirmationAction>
          <ConfirmationAction
            disabled={disabled}
            onClick={() => onDecide(true)}
            className={cn('h-8 px-3 text-sm', approval.risk === 'high' && 'bg-destructive text-white hover:bg-destructive/90')}
          >
            <CheckIcon className="size-3.5" /> Approve
          </ConfirmationAction>
        </ConfirmationActions>
      </ConfirmationRequest>
      <ConfirmationAccepted>
        <Outcome icon={<CheckIcon className="size-3.5 text-primary" />}>You approved this step</Outcome>
      </ConfirmationAccepted>
      <ConfirmationRejected>
        <Outcome icon={<XIcon className="size-3.5" />}>You declined this step</Outcome>
      </ConfirmationRejected>
      {expired && (
        <Outcome icon={<ClockIcon className="size-3.5" />}>
          <span>This request expired.</span>
          {onAskAgain ? (
            <button
              type="button"
              disabled={disabled}
              onClick={onAskAgain}
              className="rounded-sm font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
            >
              Ask again
            </button>
          ) : (
            <span>Ask again to retry it.</span>
          )}
        </Outcome>
      )}

      {approval.screenshot && (
        <Dialog open={zoom} onOpenChange={setZoom}>
          <DialogContent className="max-w-[min(64rem,calc(100vw-2rem))] p-2 sm:max-w-[min(64rem,calc(100vw-2rem))]">
            <DialogTitle className="sr-only">{approval.title}</DialogTitle>
            <DialogDescription className="sr-only">Screenshot attached to the approval request.</DialogDescription>
            {/* eslint-disable-next-line @next/next/no-img-element -- data URL from the sandbox */}
            <img src={approval.screenshot} alt={`Screenshot: ${approval.title}`} className="h-auto w-full rounded-md" />
          </DialogContent>
        </Dialog>
      )}
    </Confirmation>
  );
}

function Outcome({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <p role="status" className="col-span-full ml-10 flex items-center gap-1.5 text-xs text-muted-foreground">
      {icon}
      {children}
    </p>
  );
}
