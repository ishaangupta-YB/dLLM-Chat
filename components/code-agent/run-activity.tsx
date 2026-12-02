"use client";

import { useEffect, useState } from "react";
import { BrainIcon, CloudIcon, HammerIcon, PencilLineIcon, PlugIcon, ShieldQuestionIcon } from "lucide-react";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { useActivityStore, type ActivityPhase } from "@/lib/code-agent/activity";
import { cn } from "@/lib/utils";

const ICONS: Record<ActivityPhase, typeof BrainIcon> = {
  connecting: PlugIcon,
  sandbox: CloudIcon,
  thinking: BrainIcon,
  tools: HammerIcon,
  writing: PencilLineIcon,
  waiting: ShieldQuestionIcon,
};

function fmt(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Ticks once a second while mounted (only the running turn mounts it). */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

/**
 * Live status of the running agent turn: what it is doing now, the step, and
 * timers, so long thinking or builds never look stuck. Renders nothing when
 * the conversation has no running turn.
 */
export function RunActivity({
  conversationId,
  messageId,
  compact = false,
  className,
}: {
  conversationId: string;
  messageId?: string;
  compact?: boolean;
  className?: string;
}) {
  const activity = useActivityStore((s) => s.byConversation[conversationId]);
  const visible = !!activity && (!messageId || activity.messageId === messageId);
  const now = useNow(visible);
  if (!visible || !activity) return null;
  const Icon = ICONS[activity.phase];
  const total = fmt(now - activity.startedAt);
  const phaseFor = now - activity.since;

  if (compact) {
    return (
      <span className={cn("flex min-w-0 items-center gap-1.5 text-muted-foreground", className)} data-testid="run-activity-compact">
        <span className="relative flex size-1.5 shrink-0" aria-hidden>
          <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary opacity-60" />
          <span className="relative inline-flex size-1.5 rounded-full bg-primary" />
        </span>
        <span className="min-w-0 truncate">Agent: {activity.label}</span>
        <span className="shrink-0 tabular-nums" aria-hidden>
          {total}
        </span>
      </span>
    );
  }

  return (
    <div
      className={cn(
        "flex w-fit max-w-full items-center gap-2 rounded-full border border-border/70 bg-card/70 py-1 pr-3 pl-1.5 text-xs shadow-xs backdrop-blur-sm",
        "fade-in-0 slide-in-from-bottom-1 animate-in duration-300",
        className,
      )}
      data-testid="run-activity"
      data-phase={activity.phase}
    >
      <span className="relative flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
        <span className="absolute inset-0 animate-ping rounded-full bg-primary/15 [animation-duration:2s]" aria-hidden />
        <Icon className="relative size-3" aria-hidden />
      </span>
      {/* Only the label is announced; timers would be noisy for screen readers. */}
      <span role="status" aria-live="polite" className="min-w-0 truncate">
        <Shimmer className="text-xs" duration={2.2}>
          {activity.label}
        </Shimmer>
      </span>
      <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground tabular-nums" aria-hidden>
        {activity.step > 0 && <span>step {activity.step}</span>}
        {activity.toolsDone > 0 && <span>· {activity.toolsDone} done</span>}
        <span>· {total}</span>
        {phaseFor >= 8000 && activity.phase === "thinking" && <span className="hidden sm:inline">(deep reasoning)</span>}
      </span>
    </div>
  );
}
