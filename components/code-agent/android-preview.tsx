"use client";

// Preview for the Android engine: the device sandbox's screen streamed live
// (MJPEG from our in-sandbox server) inside a phone frame. "Interact" lets
// the owner tap, swipe and type on the real device. The builder and device
// sandboxes are kept alive by heartbeats only while this project is open and
// the tab is visible (useSandboxLifecycle).
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeftIcon, CircleIcon, HandIcon, Loader2Icon, PowerIcon, SmartphoneIcon, SquareIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { applySandboxEvent, setProjectDevice, setProjectSandbox } from "@/lib/code-agent/use-code-agent";
import { useWorkspaceStore } from "@/lib/code-agent/workspace-store";
import { sandboxFetch, SandboxApiError } from "@/lib/sandbox/client-api";
import type { SandboxInfoResponse } from "@/lib/sandbox/types";
import { useSandboxLifecycle } from "@/lib/sandbox/use-sandbox-lifecycle";
import { useChatStore } from "@/lib/store/chat-store";
import { RunActivity } from "./run-activity";
import { cn } from "@/lib/utils";

const DEVICE_W = 720;
const DEVICE_H = 1280;

type InputEvent =
  | { type: "tap"; x: number; y: number }
  | { type: "swipe"; x1: number; y1: number; x2: number; y2: number; ms: number }
  | { type: "text"; text: string }
  | { type: "key"; key: "BACK" | "HOME" | "ENTER" | "DEL" | "APP_SWITCH" };

async function sendInput(url: string, e: InputEvent): Promise<void> {
  try {
    await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(e), referrerPolicy: "no-referrer" });
  } catch {
    /* the next frame shows whether it worked */
  }
}

/** Reconnect the project's device after a reload (the live view URL is never persisted). */
async function connectDevice(conversationId: string): Promise<void> {
  const ref = useChatStore.getState().conversations[conversationId]?.project?.device;
  if (!ref) return;
  useWorkspaceStore.getState().setPhone({ status: "starting", id: ref.id });
  try {
    const r = await sandboxFetch<SandboxInfoResponse>("connect", { sandboxId: ref.id, token: ref.token });
    applySandboxEvent(conversationId, {
      t: "sandbox",
      id: r.sandbox.id,
      kind: "device",
      status: "ready",
      token: r.sandbox.token || ref.token,
      streamUrl: r.sandbox.streamUrl,
      inputUrl: r.sandbox.inputUrl,
    });
  } catch (err) {
    if (useChatStore.getState().activeId !== conversationId) return;
    setProjectDevice(conversationId, undefined);
    useWorkspaceStore.getState().setPhone({
      status: "gone",
      id: ref.id,
      message: err instanceof SandboxApiError && err.status === 404 ? "The device was shut down to save resources. It restarts on the next run." : "Could not reach the device.",
    });
  }
}

/** Builder status after a reload (resumes a paused build machine). */
async function connectBuilder(conversationId: string): Promise<void> {
  const ref = useChatStore.getState().conversations[conversationId]?.project?.sandbox;
  if (!ref) return;
  try {
    const r = await sandboxFetch<SandboxInfoResponse>("connect", { sandboxId: ref.id, token: ref.token });
    applySandboxEvent(conversationId, { t: "sandbox", id: r.sandbox.id, kind: "android", status: "ready", token: r.sandbox.token || ref.token });
  } catch (err) {
    if (err instanceof SandboxApiError && err.status === 404) setProjectSandbox(conversationId, undefined);
  }
}

export function AndroidPreview({ conversationId, className }: { conversationId: string; className?: string }) {
  const project = useChatStore((s) => s.conversations[conversationId]?.project);
  const streaming = useChatStore((s) => s.streaming?.conversationId === conversationId);
  const phone = useWorkspaceStore((s) => s.phone);
  const builderView = useWorkspaceStore((s) => s.sandbox);
  const setPhone = useWorkspaceStore((s) => s.setPhone);
  const patchSandbox = useWorkspaceStore((s) => s.patchSandbox);
  const [interactive, setInteractive] = useState(false);
  const [imgKey, setImgKey] = useState(0);
  const [loadedKey, setLoadedKey] = useState("");
  const tried = useRef<{ device?: string; builder?: string }>({});

  const builder = project?.sandbox;
  const device = project?.device;

  useEffect(() => {
    if (device && phone.status === "idle" && tried.current.device !== device.id) {
      tried.current.device = device.id;
      void connectDevice(conversationId);
    }
  }, [conversationId, device, phone.status]);
  useEffect(() => {
    if (builder && builderView.status === "idle" && tried.current.builder !== builder.id) {
      tried.current.builder = builder.id;
      void connectBuilder(conversationId);
    }
  }, [conversationId, builder, builderView.status]);

  const deviceLive = device && phone.status === "ready" && phone.id === device.id ? device : null;
  useSandboxLifecycle(deviceLive, {
    onEnded: (_status, message) => {
      setProjectDevice(conversationId, undefined);
      setPhone({ status: "gone", message: message ?? "The device was shut down to save resources. It restarts on the next run." });
    },
  });
  const builderLive = builder && builderView.status === "ready" && builderView.id === builder.id ? builder : null;
  useSandboxLifecycle(builderLive, {
    onEnded: (status, message) => {
      if (status === "paused") patchSandbox({ status: "paused", message: "The build machine is paused. It resumes on your next message." });
      else {
        setProjectSandbox(conversationId, undefined);
        patchSandbox({ status: "gone", message: message ?? "The build machine is gone. Your files are restored on the next run." });
      }
    },
  });

  const streamUrl = phone.status === "ready" ? phone.streamUrl : undefined;
  const inputUrl = phone.status === "ready" ? phone.inputUrl : undefined;
  const frameKey = streamUrl ? `${streamUrl}#${imgKey}` : "";
  const loaded = !!frameKey && loadedKey === frameKey;
  useEffect(() => {
    if (!frameKey) return;
    // Some browsers fire no load event for multipart (MJPEG) images: reveal anyway.
    const t = window.setTimeout(() => setLoadedKey(frameKey), 2000);
    return () => window.clearTimeout(t);
  }, [frameKey]);

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", className)} data-testid="android-preview">
      <div className="flex h-8 shrink-0 items-center gap-2 border-border/70 border-b px-3 text-xs" role="status" data-testid="android-status" data-status={phone.status}>
        <SmartphoneIcon className="size-3.5 text-muted-foreground" aria-hidden />
        <span className="shrink-0">{STATUS_TEXT[phone.status]}</span>
        <RunActivity conversationId={conversationId} compact className="ml-auto max-w-[65%]" />
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto bg-muted/40 p-4 dark:bg-muted/20">
        {streamUrl ? (
          <>
            <PhoneFrame
              streamUrl={streamUrl}
              imgKey={imgKey}
              loaded={loaded}
              onLoaded={() => setLoadedKey(frameKey)}
              onError={() => window.setTimeout(() => setImgKey((k) => k + 1), 1500)}
              interactive={interactive && !!inputUrl}
              inputUrl={inputUrl}
            />
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant={interactive ? "default" : "outline"}
                className="h-7 gap-1.5 rounded-full px-3 text-xs"
                onClick={() => setInteractive((v) => !v)}
                disabled={!inputUrl}
                aria-pressed={interactive}
                data-testid="android-interact"
              >
                <HandIcon className="size-3.5" /> {interactive ? "Interacting" : "Interact"}
              </Button>
              {interactive && inputUrl && (
                <>
                  <NavButton label="Back" onClick={() => void sendInput(inputUrl, { type: "key", key: "BACK" })}>
                    <ArrowLeftIcon className="size-3.5" />
                  </NavButton>
                  <NavButton label="Home" onClick={() => void sendInput(inputUrl, { type: "key", key: "HOME" })}>
                    <CircleIcon className="size-3.5" />
                  </NavButton>
                  <NavButton label="Recent apps" onClick={() => void sendInput(inputUrl, { type: "key", key: "APP_SWITCH" })}>
                    <SquareIcon className="size-3" />
                  </NavButton>
                </>
              )}
            </div>
            {interactive && streaming && (
              <p className="max-w-64 text-center text-[11px] text-muted-foreground">The agent is also using the device; your taps may interfere with its checks.</p>
            )}
          </>
        ) : (
          <EmptyState status={phone.status} message={phone.message} streaming={streaming} hasProject={!!builder} />
        )}
      </div>
    </div>
  );
}

const STATUS_TEXT: Record<string, string> = {
  idle: "Device off",
  starting: "Starting device…",
  ready: "Live",
  gone: "Device off",
  error: "Device error",
};

function NavButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Button size="icon-sm" variant="outline" className="size-7 rounded-full" aria-label={label} title={label} onClick={onClick}>
      {children}
    </Button>
  );
}

function EmptyState({ status, message, streaming, hasProject }: { status: string; message?: string; streaming: boolean; hasProject: boolean }) {
  const starting = status === "starting";
  return (
    <div className="flex max-w-72 flex-col items-center gap-3 text-center">
      <div className="flex h-24 w-14 items-center justify-center rounded-2xl border-2 border-border bg-background shadow-xs">
        {starting ? <Loader2Icon className="size-5 animate-spin text-primary" /> : <PowerIcon className={cn("size-5 text-muted-foreground", streaming && "animate-pulse text-primary")} />}
      </div>
      <p className="font-medium text-sm">{starting ? "Starting the Android device…" : hasProject || streaming ? "The device starts when the app first runs" : "Your Android app will appear here"}</p>
      <p className="text-muted-foreground text-xs">
        {message ??
          (starting
            ? "Booting Android 16. This takes a few seconds."
            : "Describe an app. Mercury writes Kotlin + Jetpack Compose, builds the APK and runs it on a real Android 16 device you can watch and use.")}
      </p>
    </div>
  );
}

function PhoneFrame({
  streamUrl,
  imgKey,
  loaded,
  onLoaded,
  onError,
  interactive,
  inputUrl,
}: {
  streamUrl: string;
  imgKey: number;
  loaded: boolean;
  onLoaded: () => void;
  onError: () => void;
  interactive: boolean;
  inputUrl?: string;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const down = useRef<{ x: number; y: number; t: number } | null>(null);
  const textBuf = useRef("");
  const textTimer = useRef<number | null>(null);

  const toDevice = useCallback((clientX: number, clientY: number) => {
    const r = boxRef.current?.getBoundingClientRect();
    if (!r || !r.width || !r.height) return null;
    const x = Math.round(((clientX - r.left) / r.width) * DEVICE_W);
    const y = Math.round(((clientY - r.top) / r.height) * DEVICE_H);
    if (x < 0 || y < 0 || x > DEVICE_W || y > DEVICE_H) return null;
    return { x, y };
  }, []);

  const flushText = useCallback(() => {
    textTimer.current = null;
    const t = textBuf.current;
    textBuf.current = "";
    if (t && inputUrl) void sendInput(inputUrl, { type: "text", text: t });
  }, [inputUrl]);

  useEffect(() => () => void (textTimer.current && window.clearTimeout(textTimer.current)), []);

  const onPointerDown = (e: React.PointerEvent) => {
    if (!interactive) return;
    const p = toDevice(e.clientX, e.clientY);
    if (p) down.current = { ...p, t: performance.now() };
    boxRef.current?.focus();
  };
  const onPointerUp = (e: React.PointerEvent) => {
    if (!interactive || !inputUrl || !down.current) return;
    const start = down.current;
    down.current = null;
    const end = toDevice(e.clientX, e.clientY) ?? start;
    const dist = Math.hypot(end.x - start.x, end.y - start.y);
    if (dist < 18) void sendInput(inputUrl, { type: "tap", x: start.x, y: start.y });
    else void sendInput(inputUrl, { type: "swipe", x1: start.x, y1: start.y, x2: end.x, y2: end.y, ms: Math.min(1500, Math.max(120, Math.round(performance.now() - start.t))) });
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!interactive || !inputUrl || e.metaKey || e.ctrlKey || e.altKey) return;
    const special: Record<string, InputEvent> = {
      Enter: { type: "key", key: "ENTER" },
      Backspace: { type: "key", key: "DEL" },
      Escape: { type: "key", key: "BACK" },
    };
    if (special[e.key]) {
      e.preventDefault();
      flushText();
      void sendInput(inputUrl, special[e.key]);
      return;
    }
    if (e.key.length === 1 && /[\x20-\x7e]/.test(e.key)) {
      e.preventDefault();
      textBuf.current += e.key;
      if (textBuf.current.length >= 120) flushText();
      else {
        if (textTimer.current) window.clearTimeout(textTimer.current);
        textTimer.current = window.setTimeout(flushText, 250);
      }
    }
  };

  return (
    <div
      className={cn(
        "relative rounded-[2.2rem] border border-border bg-neutral-900 p-2.5 shadow-[0_24px_60px_-20px_rgb(0_0_0/0.45)] transition-shadow duration-300 dark:bg-neutral-950",
        interactive && "ring-2 ring-primary/60",
      )}
      style={{ height: "min(100%, 760px)", aspectRatio: `${DEVICE_W + 40} / ${DEVICE_H + 40}` }}
    >
      <div
        ref={boxRef}
        tabIndex={interactive ? 0 : -1}
        role={interactive ? "application" : "img"}
        aria-label={interactive ? "Android device. Click to tap, drag to swipe, type to enter text." : "Live Android device screen"}
        className={cn("relative size-full overflow-hidden rounded-[1.7rem] bg-black outline-none", interactive ? "cursor-pointer touch-none" : "cursor-default")}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerLeave={() => (down.current = null)}
        onKeyDown={onKeyDown}
        onBlur={flushText}
        data-testid="android-screen"
        data-interactive={interactive || undefined}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- MJPEG stream; next/image cannot render it */}
        <img
          key={`${streamUrl}#${imgKey}`}
          src={streamUrl}
          alt=""
          draggable={false}
          referrerPolicy="no-referrer"
          className={cn("size-full select-none object-contain transition-opacity duration-500", loaded ? "opacity-100" : "opacity-0")}
          onLoad={onLoaded}
          onError={onError}
          data-testid="android-stream"
        />
        {!loaded && (
          <div className="absolute inset-0 flex items-center justify-center">
            <Loader2Icon className="size-5 animate-spin text-white/70" />
          </div>
        )}
      </div>
    </div>
  );
}
