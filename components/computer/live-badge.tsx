'use client';
// Header badge while any sandbox of this tab runs: "Live 1:23 · $0.01".
// Click focuses the session (opens its conversation and the side panel).
import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useChatStore } from '@/lib/store/chat-store';
import { formatCost, formatElapsed, liveSummary, runningRefs, useSandboxStore } from '@/lib/store/sandbox-store';

export function LiveBadge() {
  const refs = useSandboxStore(useShallow((s) => runningRefs(s.byConversation)));
  const [now, setNow] = useState(() => Date.now());
  const live = refs.length > 0;

  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [live]);

  const { seconds, costUsd } = useMemo(() => liveSummary(refs, Math.max(now, refs[0]?.startedAt ?? 0)), [refs, now]);
  if (!live) return null;

  // Prefer a desktop session: it is the one with a live view.
  const target = refs.find((r) => r.kind === 'desktop') ?? refs[0];
  const focus = () => {
    if (!target.conversationId) return;
    const chat = useChatStore.getState();
    if (chat.activeId !== target.conversationId && chat.conversations[target.conversationId]) {
      chat.selectConversation(target.conversationId);
    }
    if (target.kind === 'desktop') useSandboxStore.getState().openPanel(target.conversationId);
  };
  const elapsed = formatElapsed(seconds);
  const cost = formatCost(costUsd);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          data-testid="live-badge"
          onClick={focus}
          aria-label={`Live sandbox, ${elapsed} elapsed, about ${cost}. Show session`}
          className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-2.5 font-medium text-xs text-foreground tabular-nums outline-none transition-colors hover:bg-primary/15 focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <span aria-hidden className="size-1.5 rounded-full bg-primary" />
          <span className="text-primary">Live</span>
          <span>{elapsed}</span>
          <span aria-hidden className="hidden text-muted-foreground sm:inline">·</span>
          <span className="hidden text-muted-foreground sm:inline">{cost}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-64">
        {refs.length === 1 ? 'A sandbox is running' : `${refs.length} sandboxes are running`}. Estimated cost at E2B list
        price. Click to show the session.
      </TooltipContent>
    </Tooltip>
  );
}
