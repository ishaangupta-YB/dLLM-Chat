'use client';
// "Tools and connectors" submenu of the composer's + menu: quick toggles for
// agent tools, web search and MCP servers, plus a link to the full settings
// dialog (Tools & connectors tab).
import type { ReactNode } from 'react';
import { BlocksIcon, GlobeIcon, PlugIcon, Settings2Icon, WrenchIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { CURATED_MCP_SERVERS } from '@/lib/agent/mcp/servers';
import { getPresetMeta } from '@/lib/agent/presets-meta';
import { useChatStore } from '@/lib/store/chat-store';
import type { ToolSettings } from '@/lib/types';
import { useByokKeys } from './use-keys';

export function countActiveTools(t: ToolSettings): number {
  if (!t.enabled) return 0;
  return (
    (t.webSearch ? 1 : 0) +
    (t.utilities ? 1 : 0) +
    CURATED_MCP_SERVERS.filter((s) => t.mcp[s.id]).length +
    t.customMcp.filter((s) => s.enabled).length
  );
}

/** Toggling a row keeps the menu open so several can be changed in a row. */
const keepOpen = (e: Event) => e.preventDefault();

function ToggleRow({
  icon,
  title,
  hint,
  checked,
  disabled,
  onChange,
}: {
  icon: ReactNode;
  title: string;
  hint?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <DropdownMenuCheckboxItem
      checked={checked}
      disabled={disabled}
      onCheckedChange={(v) => onChange(v === true)}
      onSelect={keepOpen}
      className="gap-2.5 py-1.5"
    >
      <span className="flex size-6 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{title}</span>
        {hint && <span className="block truncate text-muted-foreground text-xs">{hint}</span>}
      </span>
    </DropdownMenuCheckboxItem>
  );
}

export function ToolsSubmenu({ disabled, onManage }: { disabled?: boolean; onManage: () => void }) {
  const tools = useChatStore((s) => s.settings.tools);
  const preset = useChatStore((s) => s.settings.agentPreset);
  const setSettings = useChatStore((s) => s.setSettings);
  const { keys } = useByokKeys();

  const patch = (p: Partial<ToolSettings>) => setSettings({ tools: { ...useChatStore.getState().settings.tools, ...p } });
  const active = countActiveTools(tools);
  const presetMeta = getPresetMeta(preset);
  const focused = presetMeta.id === 'clinic' || presetMeta.id === 'sql';
  const off = !tools.enabled;

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger id="composer-tools-trigger" disabled={disabled} className="gap-2.5">
        <BlocksIcon />
        <span className="flex-1">Tools and connectors</span>
        {active > 0 && (
          <Badge variant="secondary" className="h-4 min-w-4 rounded-full px-1 text-[10px] tabular-nums">
            {active}
          </Badge>
        )}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        data-testid="tools-menu"
        sideOffset={6}
        className="max-h-[min(70vh,30rem)] w-[min(20rem,calc(100vw-2rem))] overflow-y-auto"
      >
        <ToggleRow
          icon={<BlocksIcon className="size-3.5" />}
          title="Enable tools"
          hint="Let Mercury search, calculate and use connectors"
          checked={tools.enabled}
          onChange={(v) => patch({ enabled: v })}
        />
        {focused && (
          <p className="mx-2 my-1 rounded-md bg-muted px-2 py-1.5 text-muted-foreground text-xs">
            The {presetMeta.name} agent uses its own demo tools; these apply in General and Research.
          </p>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-[11px] text-muted-foreground uppercase tracking-wide">Built-in</DropdownMenuLabel>
        <ToggleRow
          icon={<GlobeIcon className="size-3.5" />}
          title="Web search"
          hint={keys.tavily ? 'Tavily (your key)' : 'Free search (Exa, Wikipedia)'}
          checked={tools.webSearch}
          disabled={off}
          onChange={(v) => patch({ webSearch: v })}
        />
        <ToggleRow
          icon={<WrenchIcon className="size-3.5" />}
          title="Utilities"
          hint="Time, calculator, page reader"
          checked={tools.utilities}
          disabled={off}
          onChange={(v) => patch({ utilities: v })}
        />
        <DropdownMenuLabel className="text-[11px] text-muted-foreground uppercase tracking-wide">
          Connectors (MCP)
        </DropdownMenuLabel>
        {CURATED_MCP_SERVERS.map((s) => (
          <ToggleRow
            key={s.id}
            icon={<PlugIcon className="size-3.5" />}
            title={s.name}
            hint={s.description}
            checked={!!tools.mcp[s.id]}
            disabled={off}
            onChange={(v) => patch({ mcp: { ...useChatStore.getState().settings.tools.mcp, [s.id]: v } })}
          />
        ))}
        {tools.customMcp.map((s) => (
          <ToggleRow
            key={s.id}
            icon={<PlugIcon className="size-3.5 text-primary" />}
            title={s.name}
            hint={s.url.replace(/^https:\/\//, '')}
            checked={s.enabled}
            disabled={off}
            onChange={(v) =>
              patch({
                customMcp: useChatStore
                  .getState()
                  .settings.tools.customMcp.map((c) => (c.id === s.id ? { ...c, enabled: v } : c)),
              })
            }
          />
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onManage} className="gap-2.5 text-muted-foreground">
          <Settings2Icon /> Manage connectors
        </DropdownMenuItem>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
