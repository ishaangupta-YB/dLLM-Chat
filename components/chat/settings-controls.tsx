"use client";

import { Fragment, memo } from "react";
import { BrainIcon, ChevronDownIcon, CodeXmlIcon, WavesIcon, ZapIcon } from "lucide-react";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CHAT_MODELS, REASONING_EFFORTS, getModel, isChatModelId, isReasoningEffort } from "@/lib/models";
import { useChatStore } from "@/lib/store/chat-store";
import type { ResponseMode } from "@/lib/types";
import { cn } from "@/lib/utils";

const PROVIDER_GROUP: Record<string, string> = { mercury: "Mercury (diffusion)", cloudflare: "Cloudflare Workers AI" };

export const MODE_COPY: Record<ResponseMode, { label: string; hint: string }> = {
  streaming: {
    label: "Streaming",
    hint: "Text appears left to right as it is generated.",
  },
  diffusing: {
    label: "Diffusion",
    hint: "Watch the whole answer denoise into place, the way a diffusion LLM actually generates it.",
  },
};

export function ModeIcon({ mode, className }: { mode: ResponseMode | undefined; className?: string }) {
  return mode === "diffusing" ? (
    <WavesIcon className={cn("size-3.5", className)} />
  ) : (
    <ZapIcon className={cn("size-3.5", className)} />
  );
}

/* ------------------------------------------------------------------ model */

const MODEL_TRIGGER_ID = "composer-model-trigger";

/** Model and reasoning effort in one compact menu (Claude-style "Model · Effort"). */
export const ModelPicker = memo(function ModelPicker({ className }: { className?: string }) {
  const model = useChatStore((s) => s.settings.model);
  const effort = useChatStore((s) => s.settings.reasoningEffort);
  const setSettings = useChatStore((s) => s.setSettings);
  const current = getModel(model);
  const name = current?.name ?? model;
  // Only the efforts this model distinguishes (others are mapped server-side).
  const efforts = REASONING_EFFORTS.filter((e) => !current?.efforts || current.efforts.includes(e.id));
  const effortLabel = efforts.length ? (REASONING_EFFORTS.find((e) => e.id === effort)?.label ?? effort) : "";

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <PromptInputButton
          id={MODEL_TRIGGER_ID}
          size="sm"
          className={cn("h-8 min-w-0 gap-1.5 px-2 font-medium text-foreground/85", className)}
          aria-label={`Model: ${name}${effortLabel ? `, ${effortLabel} reasoning` : ""}. Change model`}
        >
          <span className="min-w-0 truncate">{name}</span>
          {effortLabel && <span className="hidden font-normal text-muted-foreground @[26rem]:inline">{effortLabel}</span>}
          <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
        </PromptInputButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="end"
        sideOffset={8}
        aria-labelledby={MODEL_TRIGGER_ID}
        data-testid="model-menu"
        className="w-[min(18rem,calc(100vw-2rem))]"
      >
        <DropdownMenuRadioGroup value={model} onValueChange={(v) => isChatModelId(v) && setSettings({ model: v })}>
          {CHAT_MODELS.map((m, i) => (
            <Fragment key={m.id}>
            {(i === 0 || CHAT_MODELS[i - 1].provider !== m.provider) && (
              <DropdownMenuLabel className="text-muted-foreground text-xs">{PROVIDER_GROUP[m.provider] ?? "Model"}</DropdownMenuLabel>
            )}
            <DropdownMenuRadioItem key={m.id} value={m.id} className="items-start py-2">
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="flex items-center gap-2 font-medium">
                  {m.name}
                  {m.badge && <Badge className="h-4 px-1.5 text-[10px] leading-none">{m.badge}</Badge>}
                </span>
                <span className="text-muted-foreground text-xs">{m.description}</span>
              </span>
            </DropdownMenuRadioItem>
            </Fragment>
          ))}
        </DropdownMenuRadioGroup>
        {efforts.length > 0 && (
        <>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="flex items-center gap-1.5 text-muted-foreground text-xs">
          <BrainIcon className="size-3.5" /> Reasoning effort
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={effort}
          onValueChange={(v) => isReasoningEffort(v) && setSettings({ reasoningEffort: v })}
        >
          {efforts.map((e) => (
            <DropdownMenuRadioItem key={e.id} value={e.id}>
              <span className="font-medium">{e.label}</span>
              <span className="ml-auto text-muted-foreground text-xs">{e.hint}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
});

/* ------------------------------------------------------------------- mode */

export const ResponseModeToggle = memo(function ResponseModeToggle({ className }: { className?: string }) {
  const mode = useChatStore((s) => s.settings.mode);
  const setSettings = useChatStore((s) => s.setSettings);
  // Diffusion view exists only for diffusion models (Mercury); hide it for the others.
  const diffusion = useChatStore((s) => getModel(s.settings.model)?.supportsDiffusion !== false);
  if (!diffusion) return null;

  return (
    <div
      role="radiogroup"
      aria-label="Response mode"
      className={cn("relative inline-flex h-8 items-center rounded-lg bg-muted/70 p-0.5", className)}
    >
      <span
        aria-hidden
        className={cn(
          "absolute top-0.5 bottom-0.5 left-0.5 w-[calc(50%-2px)] rounded-md bg-background shadow-sm ring-1 ring-border/60 transition-transform duration-300 ease-out",
          mode === "diffusing" && "translate-x-full",
        )}
      />
      {(["streaming", "diffusing"] as const).map((m) => (
        <Tooltip key={m}>
          <TooltipTrigger asChild>
            <button
              type="button"
              role="radio"
              aria-checked={mode === m}
              onClick={() => setSettings({ mode: m })}
              className={cn(
                "relative z-10 inline-flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 font-medium text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                mode === m ? "text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <ModeIcon mode={m} className={mode === m && m === "diffusing" ? "text-primary" : undefined} />
              <span className="@lg:inline hidden">{MODE_COPY[m].label}</span>
              <span className="sr-only @lg:hidden">{MODE_COPY[m].label}</span>
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-60">
            <span className="font-medium">{MODE_COPY[m].label}:</span> {MODE_COPY[m].hint}
          </TooltipContent>
        </Tooltip>
      ))}
    </div>
  );
});

/* -------------------------------------------------------------------- FIM */

export const FimToggle = memo(function FimToggle({ className }: { className?: string }) {
  const fim = useChatStore((s) => s.settings.fimEnabled);
  const setSettings = useChatStore((s) => s.setSettings);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <label
          className={cn(
            "inline-flex h-8 cursor-pointer select-none items-center gap-1.5 rounded-md px-2 font-medium text-muted-foreground text-xs transition-colors hover:bg-accent hover:text-foreground",
            className,
          )}
        >
          <CodeXmlIcon className="size-3.5" />
          <span>Autocomplete</span>
          <Switch
            size="sm"
            checked={fim}
            onCheckedChange={(v) => setSettings({ fimEnabled: v })}
            aria-label="FIM autocomplete in code canvas"
          />
        </label>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-60">
        Fill-in-the-middle ghost-text suggestions (mercury-edit-2) while you edit code blocks.
      </TooltipContent>
    </Tooltip>
  );
});
