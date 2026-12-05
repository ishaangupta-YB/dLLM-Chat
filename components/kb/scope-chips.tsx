"use client";
// Composer chips for the chat's knowledge-base scope: one removable chip per
// collection and a Lookup / Deep profile switch. Clicking a chip opens the
// library on that collection.
import { useEffect } from "react";
import { DatabaseIcon, XIcon } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { collectionsByIds, useKbUiStore } from "@/lib/kb/ui-store";
import { cn } from "@/lib/utils";
import { setChatProfile, toggleChatCollection, useActiveKbScope } from "./scope";

const PROFILES = [
  { id: "lookup", label: "Lookup", hint: "Quick answers from a few passages (up to 10 turns)." },
  { id: "deep", label: "Deep", hint: "Reads more widely across documents (up to 20 turns, sub-agents). Slower." },
] as const;

export function KbScopeChips({ disabled }: { disabled?: boolean }) {
  const scope = useActiveKbScope();
  const collections = useKbUiStore((s) => s.collections);
  const loaded = useKbUiStore((s) => s.loaded);
  const refresh = useKbUiStore((s) => s.refresh);
  const openLibrary = useKbUiStore((s) => s.openLibrary);
  const hasScope = scope.collectionIds.length > 0;
  useEffect(() => {
    if (hasScope && !loaded) void refresh();
  }, [hasScope, loaded, refresh]);
  if (!hasScope) return null;
  const scoped = collectionsByIds(collections, scope.collectionIds);
  const missing = loaded ? scope.collectionIds.filter((id) => !collections.some((c) => c.id === id)) : [];

  return (
    <div className="flex w-full min-w-0 flex-wrap items-center gap-1.5" data-testid="kb-scope" aria-label="Knowledge base for this chat">
      {scoped.map((c) => (
        <span
          key={c.id}
          data-testid="kb-scope-chip"
          className="inline-flex h-7 max-w-[14rem] items-center gap-1 rounded-full border border-primary/25 bg-primary/8 pr-0.5 pl-2 text-xs"
        >
          <button
            type="button"
            onClick={() => openLibrary(c.id)}
            className="inline-flex min-w-0 items-center gap-1.5 rounded-full font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            aria-label={`Knowledge base: ${c.name}. Open in library`}
          >
            <DatabaseIcon className="size-3.5 shrink-0 text-primary" />
            <span className="truncate">{c.name}</span>
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => toggleChatCollection(c.id)}
            aria-label={`Stop using ${c.name} in this chat`}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
          >
            <XIcon className="size-3" />
          </button>
        </span>
      ))}
      {missing.map((id) => (
        <span key={id} className="inline-flex h-7 items-center gap-1 rounded-full border border-dashed pr-0.5 pl-2 text-muted-foreground text-xs">
          Deleted collection
          <button
            type="button"
            onClick={() => toggleChatCollection(id)}
            aria-label="Remove deleted collection from this chat"
            className="inline-flex size-6 items-center justify-center rounded-full hover:bg-accent"
          >
            <XIcon className="size-3" />
          </button>
        </span>
      ))}
      <div role="radiogroup" aria-label="Knowledge base search depth" className="ml-auto inline-flex h-7 items-center rounded-full bg-muted/70 p-0.5" data-testid="kb-profile">
        {PROFILES.map((p) => (
          <Tooltip key={p.id}>
            <TooltipTrigger asChild>
              <button
                type="button"
                role="radio"
                aria-checked={scope.profile === p.id}
                disabled={disabled}
                onClick={() => setChatProfile(p.id)}
                className={cn(
                  "h-6 rounded-full px-2.5 font-medium text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60",
                  scope.profile === p.id ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {p.label}
              </button>
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-60">
              {p.hint}
            </TooltipContent>
          </Tooltip>
        ))}
      </div>
    </div>
  );
}
