"use client";

// Preview for the Vite engine: the sandbox's live dev server in an iframe,
// with a status line (Starting / Ready / Paused · Resume / Gone · Restore).
// The sandbox is kept alive by heartbeats only while this project is open
// and the tab is visible (useSandboxLifecycle).
import { useCallback, useEffect, useRef } from "react";
import { BoxIcon, Loader2Icon, PauseCircleIcon, RotateCcwIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { applySandboxEvent, setProjectSandbox, syncSandbox } from "@/lib/code-agent/use-code-agent";
import { DEVICE_WIDTH, useWorkspaceStore } from "@/lib/code-agent/workspace-store";
import { sandboxFetch, SandboxApiError } from "@/lib/sandbox/client-api";
import type { SandboxInfoResponse } from "@/lib/sandbox/types";
import { useSandboxLifecycle } from "@/lib/sandbox/use-sandbox-lifecycle";
import { useChatStore } from "@/lib/store/chat-store";
import { RunActivity } from "./run-activity";
import { cn } from "@/lib/utils";

export const PAUSED_MESSAGE = "Paused to save resources. Click to resume.";

/** Connect to (and resume) the project's sandbox; updates the workspace state. */
export async function resumeSandbox(conversationId: string): Promise<void> {
  const ref = useChatStore.getState().conversations[conversationId]?.project?.sandbox;
  if (!ref) return;
  const ws = useWorkspaceStore.getState();
  ws.setSandbox({ status: "starting", id: ref.id, previewUrl: ws.sandbox.previewUrl });
  try {
    const r = await sandboxFetch<SandboxInfoResponse>("connect", { sandboxId: ref.id, token: ref.token });
    applySandboxEvent(conversationId, {
      t: "sandbox",
      id: r.sandbox.id,
      kind: "code",
      status: r.sandbox.status === "paused" ? "paused" : "ready",
      token: r.sandbox.token || ref.token,
      previewUrl: r.sandbox.previewUrl,
    });
  } catch (err) {
    if (useChatStore.getState().activeId !== conversationId) return;
    if (err instanceof SandboxApiError && err.status === 404) {
      setProjectSandbox(conversationId, undefined);
      useWorkspaceStore.getState().setSandbox({ status: "gone", id: ref.id, message: "The sandbox is gone. Restore it from your files." });
    } else {
      useWorkspaceStore.getState().setSandbox({ status: "error", id: ref.id, message: (err as Error)?.message || "Could not reach the sandbox." });
    }
  }
}

export function SandboxPreview({ conversationId, className }: { conversationId: string; className?: string }) {
  const ref = useChatStore((s) => s.conversations[conversationId]?.project?.sandbox);
  const streaming = useChatStore((s) => s.streaming?.conversationId === conversationId);
  const view = useWorkspaceStore((s) => s.sandbox);
  const device = useWorkspaceStore((s) => s.device);
  const reloadKey = useWorkspaceStore((s) => s.reloadKey);
  const patchSandbox = useWorkspaceStore((s) => s.patchSandbox);
  const connecting = useRef<string | null>(null);

  // Opening a project with a sandbox: connect once (resumes a paused one).
  useEffect(() => {
    if (!ref || view.status !== "idle" || connecting.current === ref.id) return;
    connecting.current = ref.id;
    void resumeSandbox(conversationId);
  }, [conversationId, ref, view.status]);

  const live = ref && view.status === "ready" && view.id === ref.id ? ref : null;
  useSandboxLifecycle(live, {
    onEnded: (status, message) => {
      if (status === "paused") patchSandbox({ status: "paused", message: PAUSED_MESSAGE });
      else {
        setProjectSandbox(conversationId, undefined);
        patchSandbox({ status: "gone", message: message ?? "The sandbox is gone." });
      }
    },
  });

  const restore = useCallback(() => void syncSandbox(conversationId), [conversationId]);
  const resume = useCallback(() => void resumeSandbox(conversationId), [conversationId]);

  const status = !ref && view.status === "idle" ? "none" : view.status;
  const url = view.previewUrl && (status === "ready" || status === "starting") ? view.previewUrl : null;

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", className)} data-testid="sandbox-preview">
      <StatusLine conversationId={conversationId} status={status} message={view.message} streaming={streaming} onResume={resume} onRestore={restore} />
      <div className="relative min-h-0 flex-1 overflow-auto bg-muted/40 dark:bg-muted/20">
        {url && status === "ready" ? (
          <div className={cn("mx-auto h-full transition-[width] duration-300 ease-out", device !== "desktop" && "py-4")} style={{ width: DEVICE_WIDTH[device], maxWidth: "100%" }}>
            <div className={cn("h-full overflow-hidden bg-white", device !== "desktop" && "rounded-xl border border-border/80 shadow-[0_12px_40px_-12px_rgb(0_0_0/0.25)]")}>
              <iframe
                key={`${url}#${reloadKey}`}
                src={url}
                title="App preview"
                data-testid="sandbox-iframe"
                className="size-full border-0"
                sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
                referrerPolicy="no-referrer"
                allow="clipboard-write"
              />
            </div>
          </div>
        ) : (
          <div className="flex size-full flex-col items-center justify-center gap-3 p-8 text-center">
            <div className="flex size-12 items-center justify-center rounded-2xl border border-border/80 bg-background shadow-xs">
              <BoxIcon className={cn("size-5 text-muted-foreground", (streaming || status === "starting") && "animate-pulse text-primary")} />
            </div>
            <p className="font-medium text-sm">
              {status === "none" ? "Your React app will appear here" : status === "starting" ? "Starting your sandbox…" : "Preview unavailable"}
            </p>
            <p className="max-w-72 text-muted-foreground text-xs">
              {status === "none"
                ? "Describe what you want to build. Mercury writes a React + Vite app in a cloud sandbox and runs it live."
                : (view.message ?? "")}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function StatusLine({
  status,
  message,
  streaming,
  onResume,
  onRestore,
  conversationId,
}: {
  conversationId?: string;
  status: string;
  message?: string;
  streaming: boolean;
  onResume: () => void;
  onRestore: () => void;
}) {
  if (status === "none") return null;
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-border/70 border-b px-3 text-xs" data-testid="sandbox-status" data-status={status} role="status">
      {status === "starting" && (
        <>
          <Loader2Icon className="size-3.5 animate-spin text-primary" /> Starting…
        </>
      )}
      {status === "ready" && (
        <>
          <span className="size-2 rounded-full bg-emerald-500" aria-hidden /> Ready
          {conversationId && <RunActivity conversationId={conversationId} compact className="ml-auto max-w-[70%]" />}
        </>
      )}
      {status === "paused" && (
        <>
          <PauseCircleIcon className="size-3.5 text-muted-foreground" />
          <span className="text-muted-foreground">{message ?? PAUSED_MESSAGE}</span>
          <Button size="sm" variant="outline" className="ml-auto h-6 px-2 text-xs" onClick={onResume} disabled={streaming}>
            Resume
          </Button>
        </>
      )}
      {(status === "gone" || status === "error") && (
        <>
          <span className="size-2 rounded-full bg-muted-foreground/60" aria-hidden />
          <span className="min-w-0 truncate text-muted-foreground">{message ?? (status === "gone" ? "The sandbox is gone." : "Sandbox error.")}</span>
          <Button size="sm" variant="outline" className="ml-auto h-6 gap-1 px-2 text-xs" onClick={onRestore} disabled={streaming} data-testid="sandbox-restore">
            <RotateCcwIcon className="size-3" /> Restore
          </Button>
        </>
      )}
    </div>
  );
}
