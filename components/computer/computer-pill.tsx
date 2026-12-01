'use client';
// Composer pill next to Tools: Browser and Desktop toggles bound to
// settings.tools.browser / settings.tools.desktop. A 6 px dot marks it as new
// until the menu is opened once. No banners, no looping animation.
import { useCallback, useId, useState, useSyncExternalStore } from 'react';
import { ArrowUpRightIcon, GlobeIcon, LoaderCircleIcon, MonitorIcon, MonitorPlayIcon, Settings2Icon } from 'lucide-react';
import { PromptInputButton } from '@/components/ai-elements/prompt-input';
import { SettingsDialog } from '@/components/integrations/settings-dialog';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import { useChatStore } from '@/lib/store/chat-store';
import type { ToolSettings } from '@/lib/types';
import { cn } from '@/lib/utils';
import { useComputerStatus, type Availability } from './use-computer-status';

export const SEEN_COMPUTER_KEY = 'dllm-chat:seen-computer';

const seenListeners = new Set<() => void>();
function readSeen(): boolean {
  try {
    return localStorage.getItem(SEEN_COMPUTER_KEY) === '1';
  } catch {
    return true; // storage blocked: never nag
  }
}
function markSeen() {
  try {
    localStorage.setItem(SEEN_COMPUTER_KEY, '1');
  } catch {
    /* ignore */
  }
  seenListeners.forEach((l) => l());
}
const subscribeSeen = (cb: () => void) => {
  seenListeners.add(cb);
  return () => seenListeners.delete(cb);
};

export function ComputerPill({ disabled }: { disabled?: boolean }) {
  const tools = useChatStore((s) => s.settings.tools);
  const setSettings = useChatStore((s) => s.setSettings);
  const [open, setOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Server snapshot says "seen" so SSR never renders the dot.
  const seen = useSyncExternalStore(subscribeSeen, readSeen, () => true);
  const { browser, desktop, loading } = useComputerStatus(open);

  const patch = (p: Partial<ToolSettings>) => setSettings({ tools: { ...useChatStore.getState().settings.tools, ...p } });
  const active = (tools.browser ? 1 : 0) + (tools.desktop ? 1 : 0);

  const onOpenChange = useCallback(
    (v: boolean) => {
      setOpen(v);
      if (v && !seen) markSeen();
    },
    [seen],
  );

  const openSettings = () => {
    setOpen(false);
    setSettingsOpen(true);
  };

  const label = active ? `Computer (${[tools.browser && 'Browser', tools.desktop && 'Desktop'].filter(Boolean).join(', ')} on)` : 'Computer';

  return (
    <>
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <PromptInputButton
            id="composer-computer-trigger"
            data-testid="computer-pill"
            data-active={active > 0 || undefined}
            disabled={disabled}
            aria-label={label}
            tooltip={open ? undefined : 'Let Mercury use a browser or desktop'}
            className={cn('relative shrink-0 gap-1.5 px-2 text-muted-foreground', active > 0 && 'text-foreground')}
            size="sm"
          >
            <MonitorPlayIcon className={cn('size-4', active > 0 && 'text-primary')} />
            <span className="hidden @md:inline">Computer</span>
            {!seen && (
              <span
                aria-hidden
                data-testid="computer-pill-dot"
                className="absolute top-1 right-1 size-1.5 rounded-full bg-primary ring-2 ring-card"
              />
            )}
          </PromptInputButton>
        </PopoverTrigger>
        <PopoverContent side="top" align="start" className="w-[min(22rem,calc(100vw-2rem))] p-0" data-testid="computer-menu">
          <div className="flex items-start gap-3 px-3 pt-3 pb-2">
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2 text-sm font-semibold">
                Computer
                {loading && <LoaderCircleIcon aria-label="Checking availability" className="size-3.5 animate-spin text-muted-foreground" />}
              </p>
              <p className="text-xs text-muted-foreground">
                Mercury works in a private cloud sandbox. You can watch, take over, and approve risky steps.
              </p>
            </div>
          </div>
          <Separator />
          <div className="p-1.5">
            <ComputerRow
              icon={<GlobeIcon className="size-3.5" />}
              title="Browser"
              hint="Navigate sites, compare, fill forms"
              checked={!!tools.browser}
              availability={browser}
              onChange={(v) => patch({ browser: v })}
              onSettings={openSettings}
            />
            <ComputerRow
              icon={<MonitorIcon className="size-3.5" />}
              title="Desktop"
              hint="Full desktop apps, driven by a vision model"
              checked={!!tools.desktop}
              availability={desktop}
              onChange={(v) => patch({ desktop: v })}
              onSettings={openSettings}
            />
          </div>
          <Separator />
          <div className="flex items-center gap-2 p-1.5">
            <p className="min-w-0 flex-1 px-2 text-[11px] leading-snug text-muted-foreground">
              Sandboxes stop on their own when idle.
            </p>
            <Button variant="ghost" size="sm" className="shrink-0 gap-1.5 text-muted-foreground" onClick={openSettings}>
              <Settings2Icon className="size-3.5" /> Settings
            </Button>
          </div>
        </PopoverContent>
      </Popover>
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} tab="keys" />
    </>
  );
}

function ComputerRow({
  icon,
  title,
  hint,
  checked,
  availability,
  onChange,
  onSettings,
}: {
  icon: React.ReactNode;
  title: string;
  hint: string;
  checked: boolean;
  availability: Availability;
  onChange: (v: boolean) => void;
  onSettings: () => void;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  // Unavailable items can still be switched off.
  const locked = !availability.available && !checked;
  return (
    <div
      data-testid={`computer-item-${title.toLowerCase()}`}
      data-available={availability.available}
      className={cn('rounded-lg px-2 py-1.5 transition-colors', !locked && 'hover:bg-accent/60')}
    >
      <div className="flex items-center gap-3">
        <span
          className={cn(
            'flex size-7 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground',
            checked && 'border-primary/40 text-primary',
          )}
        >
          {icon}
        </span>
        <label htmlFor={id} className={cn('min-w-0 flex-1', locked ? 'cursor-not-allowed' : 'cursor-pointer')}>
          <span className={cn('block truncate text-sm font-medium', locked && 'text-muted-foreground')}>{title}</span>
          <span id={hintId} className="block text-xs text-muted-foreground">
            {availability.available ? hint : availability.reason}
          </span>
        </label>
        <Switch
          id={id}
          size="sm"
          checked={checked}
          disabled={locked}
          onCheckedChange={onChange}
          aria-label={title}
          aria-describedby={hintId}
        />
      </div>
      {!availability.available && availability.settings && (
        <button
          type="button"
          onClick={onSettings}
          className="mt-1 ml-10 inline-flex items-center gap-0.5 rounded-sm text-xs font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          Open Settings <ArrowUpRightIcon className="size-3" />
        </button>
      )}
    </div>
  );
}
