'use client';
// One subagent run (Browser / Computer / Code) inside an assistant message:
// task, status and the summary it handed back. A run that hit its step
// budget reports "[step-limit] ..." and offers Continue.
import { CheckIcon, Code2Icon, GlobeIcon, MonitorIcon, PlayIcon } from 'lucide-react';
import { Shimmer } from '@/components/ai-elements/shimmer';
import { Button } from '@/components/ui/button';
import type { AgentRunRecord } from '@/lib/types';
import { cn } from '@/lib/utils';
import { formatDuration } from '@/components/agent-ui/tool-meta';

export const STEP_LIMIT_PREFIX = '[step-limit]';

const META: Record<AgentRunRecord['name'], { label: string; icon: typeof GlobeIcon }> = {
  browser: { label: 'Browser agent', icon: GlobeIcon },
  computer: { label: 'Computer agent', icon: MonitorIcon },
  code: { label: 'Code agent', icon: Code2Icon },
};

export function AgentRunBlock({
  run,
  onContinue,
  disabled,
}: {
  run: AgentRunRecord;
  /** Sends "Continue" (shown for step-limit summaries). */
  onContinue?: () => void;
  disabled?: boolean;
}) {
  const meta = META[run.name] ?? META.browser;
  const running = run.status === 'running';
  const summary = run.summary?.trim() ?? '';
  const stepLimit = summary.startsWith(STEP_LIMIT_PREFIX);
  const text = stepLimit ? summary.slice(STEP_LIMIT_PREFIX.length).trim() : summary;
  const duration = run.endedAt ? formatDuration(run.endedAt - run.startedAt) : null;

  return (
    <section
      data-testid="agent-run"
      data-agent={run.name}
      data-status={run.status}
      aria-label={meta.label}
      className="overflow-hidden rounded-xl border bg-card/60 shadow-xs"
    >
      <div className="flex min-w-0 items-center gap-2.5 px-3 py-2">
        <span
          className={cn(
            'flex size-6 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground',
            running && 'text-primary',
          )}
        >
          <meta.icon className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
          {running ? (
            <Shimmer as="span" duration={1.6}>
              {meta.label}
            </Shimmer>
          ) : (
            meta.label
          )}
        </span>
        <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums">
          {running ? (
            'Working'
          ) : stepLimit ? (
            'Paused'
          ) : (
            <>
              <CheckIcon className="size-3 text-primary" /> Done{duration ? ` · ${duration}` : ''}
            </>
          )}
        </span>
      </div>
      {(run.task || text) && (
        <div className="space-y-1.5 border-t px-3 py-2.5 text-[13px] leading-relaxed">
          {run.task && (
            <p className="text-muted-foreground">
              <span className="font-medium text-foreground/80">Task </span>
              {run.task}
            </p>
          )}
          {text && !running && <p className="whitespace-pre-wrap break-words text-foreground/90">{text}</p>}
          {stepLimit && onContinue && (
            <div className="flex items-center gap-2 pt-1">
              <Button size="sm" variant="outline" className="h-7 gap-1.5" disabled={disabled} onClick={onContinue}>
                <PlayIcon className="size-3" /> Continue
              </Button>
              <span className="text-xs text-muted-foreground">It reached its step budget. The sandbox kept its state.</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
