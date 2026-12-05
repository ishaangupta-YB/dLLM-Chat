"use client";

import { useEffect } from "react";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { CodeAgentApp } from "@/components/code-agent/code-agent-app";
import { ComputerSidePanel } from "@/components/computer/side-panel";
import { SandboxKeepAlive } from "@/components/computer/sandbox-keepalive";
import { DocumentViewer } from "@/components/kb/document-viewer";
import { LibraryPanel } from "@/components/kb/library-panel";
import { useChatStore } from "@/lib/store/chat-store";
import { AppSidebar } from "./app-sidebar";
import { ChatHeader } from "./chat-header";
import { ChatThread } from "./chat-thread";
import { Composer } from "./composer";
import { useStoreHydrated } from "./use-store-hydrated";
import { focusComposer } from "./utils";

export function ChatApp({ defaultSidebarOpen = true }: { defaultSidebarOpen?: boolean }) {
  const hydrated = useStoreHydrated();
  // Before hydration the persisted mode is unknown; render chat (matches SSR).
  const codeMode = useChatStore((s) => s.settings.appMode === "code") && hydrated;
  // Ctrl/Cmd + Shift + O: new chat (same shortcut as ChatGPT).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        useChatStore.getState().createConversation();
        focusComposer();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <SidebarProvider defaultOpen={defaultSidebarOpen}>
      <AppSidebar />
      <SidebarInset className="app-backdrop h-svh min-w-0 overflow-hidden">
        <ChatHeader />
        {codeMode ? (
          <CodeAgentApp />
        ) : (
          <>
            <ChatThread />
            <Composer />
          </>
        )}
      </SidebarInset>
      {/* Knowledge base: citation viewer (right panel / bottom sheet) and library. */}
      {!codeMode && <DocumentViewer />}
      <LibraryPanel />
      {/* Desktop sandboxes: heartbeat while visible, live view side panel. */}
      <SandboxKeepAlive />
      <ComputerSidePanel />
    </SidebarProvider>
  );
}
