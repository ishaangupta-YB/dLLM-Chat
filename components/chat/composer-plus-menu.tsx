"use client";
// The composer's + menu: files, tools and connectors, agent preset, dictation,
// voice mode and code autocomplete. It keeps the footer down to a few
// always-visible controls (Computer, model, response mode, send).
import { useState } from "react";
import { AudioLinesIcon, CodeXmlIcon, MicIcon, PaperclipIcon, PlusIcon } from "lucide-react";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import { AgentSubmenu } from "@/components/integrations/preset-picker";
import { SettingsDialog } from "@/components/integrations/settings-dialog";
import { ToolsSubmenu } from "@/components/integrations/tools-menu";
import { KnowledgeBaseSubmenu } from "@/components/kb/kb-menu";
import { useKbUiStore } from "@/lib/kb/ui-store";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MAX_ATTACHMENTS } from "@/lib/attachments/extract";
import { useChatStore } from "@/lib/store/chat-store";
import { cn } from "@/lib/utils";

const TRIGGER_ID = "composer-plus-trigger";

function ItemText({ title, hint }: { title: string; hint?: string }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block truncate">{title}</span>
      {hint && <span className="block truncate text-muted-foreground text-xs">{hint}</span>}
    </span>
  );
}

export function ComposerPlusMenu({
  busy,
  onAttach,
  dictation,
  voice,
}: {
  /** A reply is streaming: settings that apply to the next turn are locked. */
  busy: boolean;
  onAttach: () => void;
  dictation: { supported: boolean; listening: boolean; start: () => void };
  voice: { supported: boolean; ready: boolean; open: () => void };
}) {
  const [open, setOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Dialogs (voice mode, connectors) open once the menu has fully closed and
  // given focus back, so the menu's focus return cannot fight the dialog's.
  const [afterClose, setAfterClose] = useState<{ run: () => void } | null>(null);
  const openAfterClose = (fn: () => void) => () => setAfterClose({ run: fn });
  const fim = useChatStore((s) => s.settings.fimEnabled);
  const setSettings = useChatStore((s) => s.setSettings);

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <PromptInputButton
            id={TRIGGER_ID}
            data-testid="composer-plus"
            aria-label="Add files, tools and more"
            tooltip={open ? undefined : "Add files, tools and more"}
            size="icon-sm"
            className={cn(
              "size-8 shrink-0 rounded-full text-muted-foreground transition-transform hover:text-foreground",
              open && "bg-accent text-foreground",
            )}
          >
            <PlusIcon className={cn("size-4 transition-transform duration-200", open && "rotate-45")} />
          </PromptInputButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align="start"
          sideOffset={8}
          aria-labelledby={TRIGGER_ID}
          data-testid="composer-plus-menu"
          className="w-[min(17rem,calc(100vw-2rem))]"
          onCloseAutoFocus={(e) => {
            if (!afterClose) return;
            setAfterClose(null);
            e.preventDefault();
            afterClose.run();
          }}
        >
          <DropdownMenuItem onSelect={onAttach} data-testid="attach-button" className="gap-2.5">
            <PaperclipIcon />
            <ItemText title="Add files" hint={`PDF, DOCX, text and code (up to ${MAX_ATTACHMENTS})`} />
          </DropdownMenuItem>
          <KnowledgeBaseSubmenu disabled={busy} onOpenLibrary={openAfterClose(() => useKbUiStore.getState().openLibrary())} />
          <DropdownMenuSeparator />
          <ToolsSubmenu disabled={busy} onManage={openAfterClose(() => setSettingsOpen(true))} />
          <AgentSubmenu disabled={busy} />
          <DropdownMenuSeparator />
          {dictation.supported && (
            <DropdownMenuItem onSelect={dictation.start} disabled={dictation.listening} className="gap-2.5">
              <MicIcon />
              <ItemText title="Dictate" />
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onSelect={openAfterClose(voice.open)}
            disabled={busy || !voice.supported || !voice.ready}
            data-testid="voice-mode-button"
            aria-label="Voice mode (Mercury)"
            className="gap-2.5"
          >
            <AudioLinesIcon />
            <ItemText
              title="Voice mode"
              hint={voice.supported ? "Talk with Mercury hands-free" : "Needs speech recognition (Chrome, Edge or Safari)"}
            />
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuCheckboxItem
            checked={fim}
            onCheckedChange={(v) => setSettings({ fimEnabled: v === true })}
            onSelect={(e) => e.preventDefault()}
          >
            <span className="flex min-w-0 flex-1 items-center gap-2.5">
              <CodeXmlIcon className="text-muted-foreground" />
              <ItemText title="Code autocomplete (FIM)" hint="Ghost-text suggestions in code blocks" />
            </span>
          </DropdownMenuCheckboxItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} tab="tools" />
    </>
  );
}
