'use client';
// Compact live view of the desktop sandbox inside the assistant message:
// a 16:10 view-only thumbnail, what the agent is doing, and Expand / Take
// over / Stop. The border pulses once (1.5 s) when a new step starts, never
// under prefers-reduced-motion. Ended sessions collapse to one line.
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { HandIcon, LoaderCircleIcon, Maximize2Icon, MonitorIcon, SquareIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useChatController } from '@/lib/chat/use-chat-controller';
import { useChatStore } from '@/lib/store/chat-store';
import { isRunning, useSandboxStore } from '@/lib/store/sandbox-store';
import type { ChatMessage } from '@/lib/types';
import { cn } from '@/lib/utils';
import { safeStreamUrl, statusLine, stopSession, summarizeActivity, takeOver } from './session';
import { StreamFrame } from './stream-frame';

const PULSE_MS = 1500;

export const LiveCard = memo(function LiveCard({
  conversationId,
  message,
}: {
  conversationId: string;
  message: ChatMessage;
}) {
  const sandboxId = message.sandboxId;
  const ref = useSandboxStore((s) => s.byConversation[conversationId]?.desktop);
  const takeover = useSandboxStore((s) => (s.takeover?.sandboxId === sandboxId ? s.takeover : null));
  const openPanel = useSandboxStore((s) => s.openPanel);
  // Later turns reuse the same desktop: only the newest reply shows the card.
  const isLatest = useChatStore((s) => {
    const msgs = s.conversations[conversationId]?.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].sandboxId === sandboxId) return msgs[i].id === message.id;
    return false;
  });
  const { stop } = useChatController();

  const mine = ref && ref.id === sandboxId ? ref : undefined;
  const running = isRunning(mine);
  const activity = useMemo(() => summarizeActivity(message.toolCalls, message.agentRuns), [message.toolCalls, message.agentRuns]);
  const line = statusLine(activity, mine, running);
  const streamUrl = safeStreamUrl(mine?.streamUrl);

  // One pulse per new step.
  const cardRef = useRef<HTMLDivElement>(null);
  const lastSteps = useRef(activity.steps);
  const [pulses, setPulses] = useState(0);
  useEffect(() => {
    const prev = lastSteps.current;
    lastSteps.current = activity.steps;
    const el = cardRef.current;
    if (!el || !running || activity.steps <= prev) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || typeof el.animate !== 'function') return;
    const ring = 'color-mix(in oklch, var(--primary) 45%, transparent)';
    const clear = 'color-mix(in oklch, var(--primary) 0%, transparent)';
    el.animate(
      [
        { boxShadow: `0 0 0 0 ${ring}`, borderColor: 'color-mix(in oklch, var(--primary) 70%, transparent)' },
        { boxShadow: `0 0 0 6px ${clear}`, borderColor: 'color-mix(in oklch, var(--primary) 30%, transparent)' },
      ],
      { duration: PULSE_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', iterations: 1 },
    );
    setPulses((n) => n + 1);
  }, [activity.steps, running]);

  if (!sandboxId || !isLatest) return null;

  if (!running) {
    return (
      <div
        data-testid="live-card"
        data-state="ended"
        className="flex min-w-0 items-center gap-2.5 rounded-xl border bg-card/60 px-3 py-2 text-[13px] text-muted-foreground shadow-xs"
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md border bg-background">
          <MonitorIcon className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1 truncate">{line}</span>
      </div>
    );
  }

  const inControl = takeover?.phase === 'active';
  const connecting = takeover?.phase === 'connecting';

  return (
    <div
      ref={cardRef}
      data-testid="live-card"
      data-state="live"
      data-pulses={pulses}
      className="overflow-hidden rounded-xl border bg-card shadow-xs"
      style={{ borderColor: 'color-mix(in oklch, var(--primary) 30%, transparent)' }}
    >
      <div className="flex flex-col gap-0 sm:flex-row">
        <div className="relative shrink-0 sm:w-52">
          {streamUrl ? (
            <StreamFrame url={streamUrl} title="Live view of the sandbox (view only)" testId="live-thumbnail" />
          ) : (
            <div className="flex aspect-[16/10] w-full items-center justify-center bg-muted text-muted-foreground">
              <LoaderCircleIcon className="size-4 animate-spin" aria-hidden />
            </div>
          )}
          <button
            type="button"
            onClick={() => openPanel(conversationId)}
            className="absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset"
            aria-label="Expand live view"
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col justify-between gap-2.5 px-3 py-2.5">
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 text-[11px] font-medium tracking-wide text-primary uppercase">
              <span aria-hidden className="size-1.5 rounded-full bg-primary" />
              {inControl ? "You're in control" : 'Live'}
            </p>
            <p data-testid="live-status" className="mt-0.5 truncate text-sm font-medium text-foreground" aria-live="polite">
              {line}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="outline" className="h-7 gap-1.5 px-2.5 text-xs" onClick={() => openPanel(conversationId)}>
              <Maximize2Icon className="size-3" /> Expand
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-7 gap-1.5 px-2.5 text-xs"
              disabled={connecting || inControl}
              onClick={() => void takeOver(conversationId, stop)}
            >
              {connecting ? <LoaderCircleIcon className="size-3 animate-spin" /> : <HandIcon className="size-3" />} Take over
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className={cn('h-7 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-destructive')}
              onClick={() => void stopSession(conversationId, stop)}
            >
              <SquareIcon className="size-2.5 fill-current" /> Stop
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
});
