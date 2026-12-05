'use client';
// Agent preset controls bound to settings.agentPreset: General / Research /
// Clinic support / SQL analyst (the Inception cookbook agents). The choice
// lives in the composer's + menu; a non-default preset shows as a chip.
import { DatabaseIcon, SparklesIcon, StethoscopeIcon, TelescopeIcon, XIcon, type LucideIcon } from 'lucide-react';
import {
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { AGENT_PRESETS, getPresetMeta, type AgentPresetMeta } from '@/lib/agent/presets-meta';
import { useChatStore } from '@/lib/store/chat-store';
import { cn } from '@/lib/utils';

export const PRESET_ICONS: Record<AgentPresetMeta['icon'], LucideIcon> = {
  sparkles: SparklesIcon,
  telescope: TelescopeIcon,
  stethoscope: StethoscopeIcon,
  database: DatabaseIcon,
};

export function AgentSubmenu({ disabled }: { disabled?: boolean }) {
  const presetId = useChatStore((s) => s.settings.agentPreset);
  const setSettings = useChatStore((s) => s.setSettings);
  const current = getPresetMeta(presetId);
  const Icon = PRESET_ICONS[current.icon];

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger id="composer-preset-trigger" disabled={disabled} className="gap-2.5">
        <Icon />
        <span className="flex-1">Agent</span>
        <span className="text-muted-foreground text-xs">{current.name}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent data-testid="preset-menu" sideOffset={6} className="w-[min(20rem,calc(100vw-2rem))]">
        <DropdownMenuRadioGroup
          value={current.id}
          onValueChange={(v) => {
            const next = AGENT_PRESETS.find((p) => p.id === v);
            if (next) setSettings({ agentPreset: next.id });
          }}
        >
          {AGENT_PRESETS.map((p) => {
            const PIcon = PRESET_ICONS[p.icon];
            return (
              <DropdownMenuRadioItem key={p.id} value={p.id} data-preset={p.id} className="items-start gap-2.5 py-2">
                <PIcon className="mt-0.5" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 font-medium">
                    {p.name}
                    {p.demoData && (
                      <span className="rounded-full bg-muted px-1.5 py-px font-normal text-[10px] text-muted-foreground">
                        demo data
                      </span>
                    )}
                  </span>
                  <span className="block text-muted-foreground text-xs leading-snug">{p.description}</span>
                </span>
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** Shown next to the + button while a non-default preset is on; × returns to General. */
export function PresetChip({ disabled }: { disabled?: boolean }) {
  const presetId = useChatStore((s) => s.settings.agentPreset);
  const setSettings = useChatStore((s) => s.setSettings);
  const current = getPresetMeta(presetId);
  if (current.id === 'general') return null;
  const Icon = PRESET_ICONS[current.icon];

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          id="composer-preset-chip"
          data-testid="preset-chip"
          className="inline-flex h-8 min-w-0 shrink items-center gap-1.5 rounded-full bg-primary/10 pr-1 pl-2.5 font-medium text-primary text-xs"
        >
          <Icon className="size-3.5 shrink-0" />
          <span className="hidden min-w-0 truncate @md:inline">{current.name}</span>
          <span className="sr-only @md:hidden">{current.name}</span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => setSettings({ agentPreset: 'general' })}
            aria-label={`Turn off ${current.name}`}
            className={cn(
              'flex size-6 shrink-0 items-center justify-center rounded-full outline-none transition-colors hover:bg-primary/15 focus-visible:ring-2 focus-visible:ring-ring/50',
              disabled && 'pointer-events-none opacity-50',
            )}
          >
            <XIcon className="size-3.5" />
          </button>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-64">
        {current.description}
      </TooltipContent>
    </Tooltip>
  );
}
