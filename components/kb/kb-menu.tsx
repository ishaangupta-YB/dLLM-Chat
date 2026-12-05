"use client";
// "Knowledge base" entries of the composer's + menu: pick the collections this
// chat answers from (checkbox items) and open the library.
import { useEffect } from "react";
import { DatabaseIcon, LibraryIcon } from "lucide-react";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { useKbUiStore } from "@/lib/kb/ui-store";
import { useActiveKbScope, toggleChatCollection } from "./scope";

export function KnowledgeBaseSubmenu({ disabled, onOpenLibrary }: { disabled?: boolean; onOpenLibrary: () => void }) {
  const collections = useKbUiStore((s) => s.collections);
  const docs = useKbUiStore((s) => s.docs);
  const loaded = useKbUiStore((s) => s.loaded);
  const refresh = useKbUiStore((s) => s.refresh);
  const scope = useActiveKbScope();
  useEffect(() => {
    if (!loaded) void refresh();
  }, [loaded, refresh]);
  const active = scope.collectionIds.filter((id) => collections.some((c) => c.id === id)).length;

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger id="composer-kb-trigger" disabled={disabled} className="gap-2.5" data-testid="composer-kb-trigger">
        <DatabaseIcon />
        <span className="flex-1">Knowledge base</span>
        {active > 0 && <span className="rounded-full bg-primary/12 px-1.5 text-[11px] text-primary tabular-nums">{active}</span>}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        data-testid="kb-menu"
        sideOffset={6}
        className="max-h-[min(70vh,30rem)] w-[min(18rem,calc(100vw-2rem))] overflow-y-auto"
      >
        <DropdownMenuLabel className="text-muted-foreground text-xs">Answer this chat from</DropdownMenuLabel>
        {!loaded && <p className="px-2 py-1.5 text-muted-foreground text-xs">Loading…</p>}
        {loaded && !collections.length && <p className="px-2 py-1.5 text-muted-foreground text-xs">No collections yet. Open the library to add documents.</p>}
        {collections.map((c) => {
          const n = docs.filter((d) => d.collectionId === c.id).length;
          return (
            <DropdownMenuCheckboxItem
              key={c.id}
              checked={scope.collectionIds.includes(c.id)}
              onCheckedChange={() => toggleChatCollection(c.id)}
              onSelect={(e) => e.preventDefault()}
              data-testid="kb-menu-collection"
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{c.name}</span>
                <span className="text-muted-foreground text-xs">
                  {n} document{n === 1 ? "" : "s"}
                </span>
              </span>
            </DropdownMenuCheckboxItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onOpenLibrary} className="gap-2.5" data-testid="kb-open-library">
          <LibraryIcon />
          <span>Manage library…</span>
        </DropdownMenuItem>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
