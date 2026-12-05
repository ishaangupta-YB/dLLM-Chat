"use client";
// Budget meter: a compact ring (share of the tightest budget used) that opens
// a popover with every budget: turns, sub-calls, decisions, text sent off the
// device, tokens, cost, time and recursion depth.
import { GaugeIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import type { BudgetUsage, KbBudgets } from "@/lib/kb/contracts";
import { cn } from "@/lib/utils";
import { budgetRows } from "./format";

export function maxBudgetShare(usage: BudgetUsage | undefined, budgets: KbBudgets | undefined): number {
  const rows = budgetRows(usage, budgets).filter((r) => r.limit);
  return rows.reduce((m, r) => Math.max(m, r.used / (r.limit as number)), 0);
}

export function BudgetMeter({ usage, budgets, className }: { usage?: BudgetUsage; budgets?: KbBudgets; className?: string }) {
  const rows = budgetRows(usage, budgets);
  const share = Math.min(1, maxBudgetShare(usage, budgets));
  const pct = Math.round(share * 100);
  const r = 6;
  const circ = 2 * Math.PI * r;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="kb-budget-meter"
          aria-label={`Budget: ${pct}% of the tightest limit used. Show details`}
          className={cn("gap-1.5 text-muted-foreground", className)}
        >
          <svg viewBox="0 0 16 16" className="size-3.5 -rotate-90" aria-hidden>
            <circle cx="8" cy="8" r={r} fill="none" stroke="currentColor" strokeOpacity={0.2} strokeWidth={2.5} />
            <circle
              cx="8"
              cy="8"
              r={r}
              fill="none"
              stroke="currentColor"
              strokeWidth={2.5}
              strokeDasharray={circ}
              strokeDashoffset={circ * (1 - share)}
              className={share >= 0.9 ? "text-destructive" : share >= 0.7 ? "text-amber-500" : "text-primary"}
            />
          </svg>
          {pct}%
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-72 p-3" data-testid="kb-budget-popover">
        <p className="mb-2 flex items-center gap-1.5 font-medium text-sm">
          <GaugeIcon className="size-4 text-muted-foreground" /> Budget
        </p>
        <dl className="flex flex-col gap-2 text-xs">
          {rows.map((row) => (
            <div key={row.key} className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted-foreground">{row.label}</dt>
                <dd className="font-medium tabular-nums">{row.display}</dd>
              </div>
              {row.limit ? (
                <Progress
                  value={Math.min(100, (row.used / row.limit) * 100)}
                  className="h-1"
                  aria-label={`${row.label}: ${row.display}`}
                />
              ) : null}
            </div>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  );
}
