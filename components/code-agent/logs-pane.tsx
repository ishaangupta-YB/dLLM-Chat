"use client";

// Logs tab (Vite engine): command and dev-server output of the agent's
// turns (`log` events, persisted per message, capped).
import { useMemo } from "react";
import { Terminal } from "@/components/ai-elements/terminal";
import { useChatStore } from "@/lib/store/chat-store";
import { cn } from "@/lib/utils";

const MAX_CHARS = 200_000;

export function LogsPane({ conversationId, className }: { conversationId: string; className?: string }) {
  const messages = useChatStore((s) => s.conversations[conversationId]?.messages);
  const streaming = useChatStore((s) => s.streaming?.conversationId === conversationId);
  const output = useMemo(() => {
    const parts: string[] = [];
    for (const m of messages ?? []) for (const l of m.logs ?? []) parts.push(l.v);
    const text = parts.join("");
    return text.length > MAX_CHARS ? text.slice(-MAX_CHARS) : text;
  }, [messages]);
  return (
    <div className={cn("flex min-h-0 flex-1 flex-col p-2", className)} data-testid="logs-pane">
      <Terminal output={output || "No output yet. Commands the agent runs (installs, checks, builds) show up here.\n"} isStreaming={streaming} className="min-h-0 flex-1" />
    </div>
  );
}
