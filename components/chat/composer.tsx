"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ClipboardEvent, type KeyboardEvent } from "react";
import { SquareIcon } from "lucide-react";
import { toast } from "sonner";
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputHeader,
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
  usePromptInputController,
  type PromptInputMessage,
} from "@/components/ai-elements/prompt-input";
import { AttachmentChip } from "@/components/attachments/attachment-chip";
import { FileDropOverlay } from "@/components/attachments/file-drop-overlay";
import { useAttachmentDraft } from "@/components/attachments/use-attachment-draft";
import { PresetChip } from "@/components/integrations/preset-picker";
import { ComputerPill } from "@/components/computer/computer-pill";
import { useVoiceModeSupport, VoiceOverlay } from "@/components/voice/voice-mode-button";
import { useChatController } from "@/lib/chat/use-chat-controller";
import { useChatStore } from "@/lib/store/chat-store";
import { setPersistErrorHandler } from "@/lib/store/persist-storage";
import { createRecognizer, isRecognitionSupported, type Recognizer } from "@/lib/voice/recognition";
import { cn } from "@/lib/utils";
import { KbScopeChips } from "@/components/kb/scope-chips";
import { useKbUiStore } from "@/lib/kb/ui-store";
import { ComposerPlusMenu } from "./composer-plus-menu";
import { ModelPicker, ResponseModeToggle } from "./settings-controls";
import { COMPOSER_INPUT_ID, focusComposer } from "./utils";

const noopSubscribe = () => () => {};

/** File picker filter: the types extract.ts can read. Paste and drop accept anything and explain rejections. */
const ACCEPT = [
  ".txt,.md,.markdown,.mdx,.rst,.tex,.csv,.tsv,.json,.jsonl,.ndjson,.xml,.yaml,.yml,.toml,.ini,.cfg,.conf,.env,.log",
  ".html,.htm,.css,.scss,.js,.jsx,.mjs,.cjs,.ts,.tsx,.vue,.svelte,.py,.rb,.go,.rs,.java,.kt,.swift,.c,.h,.cpp,.hpp",
  ".cs,.php,.sh,.bash,.zsh,.sql,.graphql,.proto,.lua,.r,.dart,.scala,.diff,.patch,.srt,.vtt,.svg",
  ".pdf,.docx,text/*,application/json,application/pdf",
].join(",");

/** Surface localStorage quota errors once in a while (history is kept in this browser). */
function useStorageErrorToast() {
  useEffect(() => {
    let last = 0;
    setPersistErrorHandler((err) => {
      const name = (err as DOMException)?.name;
      const now = Date.now();
      if (now - last < 15_000) return;
      last = now;
      toast.error(
        name === "QuotaExceededError"
          ? "Browser storage is full, so this chat may not be saved. Delete old chats or large attachments."
          : "Couldn't save chats to browser storage.",
      );
    });
  }, []);
}

/** One-utterance dictation into the composer (Web Speech API), started from the + menu. */
function useDictation(onText: (text: string) => void) {
  const supported = useSyncExternalStore(noopSubscribe, isRecognitionSupported, () => false);
  const [state, setState] = useState({ listening: false, interim: "" });
  const recRef = useRef<Recognizer | null>(null);
  const onTextRef = useRef(onText);
  useEffect(() => {
    onTextRef.current = onText;
  }, [onText]);
  useEffect(() => () => recRef.current?.abort(), []);

  const start = useCallback(() => {
    recRef.current ??= createRecognizer({
      onStart: () => setState({ listening: true, interim: "" }),
      onInterim: (interim) => setState({ listening: true, interim }),
      onEnd: (text, error) => {
        setState({ listening: false, interim: "" });
        if (text) onTextRef.current(text);
        else if (error) toast.error(error.message);
      },
    });
    if (recRef.current.start()) setState({ listening: true, interim: "" });
    else toast.error("Couldn't start dictation.");
  }, []);
  const stop = useCallback(() => recRef.current?.stop(), []);

  return { supported, ...state, start, stop };
}

export function Composer() {
  useStorageErrorToast();
  return (
    <div className="pointer-events-none relative z-10 -mt-10 shrink-0 bg-gradient-to-t from-background from-55% to-transparent px-3 pt-10 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-4 sm:pb-4">
      <div className="@container pointer-events-auto mx-auto w-full max-w-[var(--chat-max-w,52rem)]">
        <PromptInputProvider>
          <ComposerForm />
        </PromptInputProvider>
        <p className="mt-2 text-center text-[11px] text-muted-foreground/80">
          Mercury can make mistakes. Check important info.
        </p>
      </div>
    </div>
  );
}

function ComposerForm() {
  const streaming = useChatStore((s) => s.streaming !== null);
  const { send, stop } = useChatController();
  const { textInput } = usePromptInputController();
  const draft = useAttachmentDraft();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const hasText = textInput.value.trim().length > 0;
  const kbScoped = useChatStore((s) => {
    const c = s.activeId ? s.conversations[s.activeId] : undefined;
    return (c?.kb?.collectionIds.length ?? 0) > 0;
  });
  const libraryOpen = useKbUiStore((s) => s.libraryOpen);
  const canSend = (hasText || draft.ready.length > 0) && !draft.extracting;

  // Desktop: focus the composer on load. Mobile: don't pop the keyboard.
  useEffect(() => {
    if (window.matchMedia("(min-width: 768px) and (pointer: fine)").matches) focusComposer();
  }, []);

  const { add: addFiles, clear: clearFiles, remove: removeFile } = draft;
  const ready = draft.ready;
  const extracting = draft.extracting;

  const onSubmit = useCallback(
    ({ text }: PromptInputMessage) => {
      // Throwing keeps the draft in the textarea (PromptInput only clears on success).
      if (useChatStore.getState().streaming) throw new Error("busy");
      if (extracting) throw new Error("extracting");
      if (!text.trim() && !ready.length) throw new Error("empty");
      void send(text, ready.length ? { attachments: ready } : undefined);
      clearFiles();
      focusComposer();
    },
    [send, ready, extracting, clearFiles],
  );

  const onDictation = useCallback(
    (spoken: string) => {
      const current = textInput.value;
      const sep = current && !/\s$/.test(current) ? " " : "";
      textInput.setInput(current + sep + spoken.trim());
    },
    [textInput],
  );
  const dictation = useDictation(onDictation);
  const voice = useVoiceModeSupport();
  const [voiceOpen, setVoiceOpen] = useState(false);

  const openFilePicker = useCallback(() => {
    const el = fileInputRef.current;
    if (!el) return;
    el.accept = ACCEPT;
    el.click();
    // The window regains focus when the picker closes (picked or cancelled).
    window.addEventListener("focus", () => setTimeout(() => el.removeAttribute("accept"), 500), { once: true });
  }, []);

  const onPaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (!files.length) return;
      e.preventDefault();
      addFiles(files);
    },
    [addFiles],
  );

  const lastItem = draft.items.at(-1);
  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      // Backspace in an empty textarea removes the last chip.
      if (e.key === "Backspace" && e.currentTarget.value === "" && lastItem) {
        e.preventDefault();
        removeFile(lastItem.id);
      }
    },
    [lastItem, removeFile],
  );

  return (
    <>
      {/* Files dropped while the library is open go to a collection, not the message. */}
      <FileDropOverlay onFiles={addFiles} disabled={libraryOpen} />
      {/* `accept` is set only while the picker is open, so this input never matches
          other file inputs' selectors (e.g. the chat import picker). */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        aria-label="Attach files"
        data-testid="composer-file-input"
        onChange={(e) => {
          if (e.currentTarget.files?.length) addFiles(e.currentTarget.files);
          e.currentTarget.value = "";
          e.currentTarget.removeAttribute("accept");
        }}
      />
      <PromptInput
        onSubmit={onSubmit}
        className={cn(
          "[&_[data-slot=input-group]]:rounded-2xl [&_[data-slot=input-group]]:border-border/80 [&_[data-slot=input-group]]:bg-card",
          "[&_[data-slot=input-group]]:shadow-[0_8px_30px_-12px_rgb(0_0_0/0.18)] dark:[&_[data-slot=input-group]]:shadow-[0_8px_30px_-12px_rgb(0_0_0/0.6)]",
          "[&_[data-slot=input-group]]:transition-[border-color,box-shadow] [&_[data-slot=input-group]]:duration-200",
          "[&_[data-slot=input-group]:focus-within]:border-primary/45! [&_[data-slot=input-group]]:ring-primary/12!",
        )}
      >
        {(draft.items.length > 0 || kbScoped) && (
          <PromptInputHeader className="cursor-default flex-col items-stretch gap-1.5 px-2.5 pt-2.5 pb-0">
            {kbScoped && <KbScopeChips disabled={streaming} />}
            {draft.items.length > 0 && (
            <div
              data-testid="composer-attachments"
              className="flex w-full gap-2 overflow-x-auto pb-1 no-scrollbar"
              aria-label="Attached files"
            >
              {draft.items.map((it) => {
                const sent = ready.find((r) => r.id === it.id);
                return (
                  <AttachmentChip
                    key={it.id}
                    name={it.name}
                    mime={it.mime}
                    size={it.size}
                    status={it.status}
                    error={it.error}
                    truncated={sent?.truncated}
                    detail={it.pages ? `${it.pages} page${it.pages === 1 ? "" : "s"}` : undefined}
                    onRemove={() => removeFile(it.id)}
                  />
                );
              })}
            </div>
            )}
          </PromptInputHeader>
        )}
        <PromptInputBody>
          <PromptInputTextarea
            id={COMPOSER_INPUT_ID}
            aria-label="Message"
            placeholder={
              kbScoped ? "Ask about your documents…" : draft.items.length ? "Ask about the attached files…" : "Ask Mercury anything…"
            }
            onPaste={onPaste}
            onKeyDown={onKeyDown}
            className="max-h-[40vh] min-h-14 px-4 pt-3.5 text-[15px] md:text-[15px]"
          />
        </PromptInputBody>
        <PromptInputFooter className="gap-2 px-2 pb-2">
          <PromptInputTools className="min-w-0 flex-1 gap-1">
            <ComposerPlusMenu
              busy={streaming}
              onAttach={openFilePicker}
              dictation={dictation}
              voice={{ ...voice, open: () => setVoiceOpen(true) }}
            />
            <ComputerPill disabled={streaming} />
            <PresetChip disabled={streaming} />
            {dictation.listening && (
              <button
                type="button"
                onClick={dictation.stop}
                aria-label="Stop dictation"
                data-testid="dictation-pill"
                className="inline-flex h-8 min-w-0 items-center gap-1.5 rounded-full bg-destructive/10 px-2.5 font-medium text-destructive text-xs outline-none transition-colors hover:bg-destructive/15 focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <span aria-hidden className="size-2 shrink-0 animate-pulse rounded-full bg-destructive" />
                <span className="min-w-0 max-w-40 truncate">{dictation.interim || "Listening…"}</span>
                <SquareIcon className="size-3 shrink-0 fill-current" />
              </button>
            )}
          </PromptInputTools>
          <div className="flex min-w-0 shrink-0 items-center gap-1">
            <ModelPicker className="max-w-[9.5rem] @[26rem]:max-w-[13rem]" />
            <ResponseModeToggle className="shrink-0" />
            <PromptInputSubmit
              status={streaming ? "streaming" : "ready"}
              onStop={stop}
              disabled={!streaming && !canSend}
              aria-label={streaming ? "Stop generating" : "Send message"}
              title={!streaming && draft.extracting ? "Waiting for files to finish reading…" : undefined}
              className={cn(
                "ml-0.5 size-9 shrink-0 rounded-xl transition-all duration-200",
                !streaming && canSend && "brand-gradient-bg text-white shadow-md hover:opacity-90",
              )}
            />
          </div>
        </PromptInputFooter>
      </PromptInput>
      {voice.supported && <VoiceOverlay open={voiceOpen} onOpenChange={setVoiceOpen} />}
    </>
  );
}
