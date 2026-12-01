'use client';
// Right-side panel with the large stream. Take over swaps the view-only
// stream for an interactive one (and stops the agent's request); Hand back
// returns control and sends "Continue". Radix Sheet traps and restores focus.
import { useEffect, useMemo, useRef } from 'react';
import { HandIcon, LoaderCircleIcon, MonitorIcon, RotateCcwIcon, SquareIcon, UndoDotIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useChatController } from '@/lib/chat/use-chat-controller';
import { useChatStore } from '@/lib/store/chat-store';
import { isRunning, useSandboxStore } from '@/lib/store/sandbox-store';
import type { ChatMessage } from '@/lib/types';
import { handBack, safeStreamUrl, statusLine, stopSession, summarizeActivity, takeOver } from './session';
import { StreamFrame } from './stream-frame';

const EMPTY: ChatMessage[] = [];

export function ComputerSidePanel() {
  const conversationId = useSandboxStore((s) => s.panelConversationId);
  const closePanel = useSandboxStore((s) => s.closePanel);
  // The panel opens from several places (live card, badge) without a Radix
  // trigger, so remember what had focus and return it on close.
  const returnFocus = useRef<HTMLElement | null>(null);
  return (
    <Sheet open={!!conversationId} onOpenChange={(o) => !o && closePanel()}>
      <SheetContent
        side="right"
        onOpenAutoFocus={() => {
          returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(e) => {
          const el = returnFocus.current;
          returnFocus.current = null;
          if (el?.isConnected) {
            e.preventDefault();
            el.focus({ preventScroll: true });
          }
        }}
        data-testid="computer-panel"
        className="w-full gap-0 p-0 sm:max-w-[min(56rem,calc(100vw-4rem))]"
      >
        {conversationId && <PanelBody conversationId={conversationId} />}
      </SheetContent>
    </Sheet>
  );
}

function PanelBody({ conversationId }: { conversationId: string }) {
  const ref = useSandboxStore((s) => s.byConversation[conversationId]?.desktop);
  const takeover = useSandboxStore((s) => (s.takeover && s.takeover.sandboxId === ref?.id ? s.takeover : null));
  const messages = useChatStore((s) => s.conversations[conversationId]?.messages ?? EMPTY);
  const streaming = useChatStore((s) => s.streaming?.conversationId === conversationId);
  const { stop, send } = useChatController();

  const running = isRunning(ref);
  const latest = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) if (ref && messages[i].sandboxId === ref.id) return messages[i];
    return undefined;
  }, [messages, ref]);
  const activity = useMemo(() => summarizeActivity(latest?.toolCalls, latest?.agentRuns), [latest]);
  const inControl = takeover?.phase === 'active';
  const connecting = takeover?.phase === 'connecting';
  const url = inControl ? takeover?.url : safeStreamUrl(ref?.streamUrl);

  // Put the keyboard in the desktop once control is granted.
  const frameRef = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (inControl) frameRef.current?.focus();
  }, [inControl, url]);

  const title = activity.driver === 'computer' ? 'Desktop session' : 'Browser session';

  return (
    <>
      <SheetHeader className="border-b px-5 pt-5 pb-4 pr-12">
        <SheetTitle className="flex items-center gap-2">
          <MonitorIcon className="size-4 text-primary" /> {title}
        </SheetTitle>
        <SheetDescription data-testid="panel-status">
          {inControl ? "You're in control. The agent is paused." : statusLine(activity, ref, running)}
        </SheetDescription>
      </SheetHeader>

      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5">
        <div
          className="overflow-hidden rounded-xl border bg-muted shadow-xs"
          style={inControl ? { borderColor: 'var(--primary)' } : undefined}
        >
          {running && url ? (
            <StreamFrame
              ref={frameRef}
              url={url}
              interactive={inControl}
              title={inControl ? 'Sandbox desktop (interactive)' : 'Sandbox desktop (view only)'}
              testId={inControl ? 'panel-stream-interactive' : 'panel-stream'}
            />
          ) : (
            <div className="flex aspect-[16/10] w-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
              {running ? (
                <>
                  <LoaderCircleIcon className="size-5 animate-spin" aria-hidden /> Connecting to the sandbox…
                </>
              ) : (
                <>
                  <MonitorIcon className="size-5" aria-hidden /> This session has ended.
                </>
              )}
            </div>
          )}
        </div>
        {takeover?.phase === 'error' && (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {takeover.error}
          </p>
        )}
        {inControl && (
          <p data-testid="in-control" className="mt-3 flex items-center gap-2 text-sm text-foreground">
            <HandIcon className="size-4 text-primary" /> You&apos;re in control. Click into the screen to type. Hand back
            when you&apos;re done.
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-3">
        {running && (
          <Button
            variant="ghost"
            size="sm"
            className="mr-auto gap-1.5 text-muted-foreground hover:text-destructive"
            onClick={() => void stopSession(conversationId, stop)}
          >
            <SquareIcon className="size-3 fill-current" /> Stop session
          </Button>
        )}
        {running && !inControl && (
          <Button size="sm" className="gap-1.5" disabled={connecting} onClick={() => void takeOver(conversationId, stop)}>
            {connecting ? (
              <LoaderCircleIcon className="size-3.5 animate-spin" />
            ) : takeover?.phase === 'error' ? (
              <RotateCcwIcon className="size-3.5" />
            ) : (
              <HandIcon className="size-3.5" />
            )}
            {takeover?.phase === 'error' ? 'Try again' : 'Take over'}
          </Button>
        )}
        {running && inControl && (
          <Button size="sm" className="gap-1.5" disabled={streaming} onClick={() => handBack((t) => send(t))}>
            <UndoDotIcon className="size-3.5" /> Hand back
          </Button>
        )}
      </div>
    </>
  );
}
