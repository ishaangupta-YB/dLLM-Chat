import 'server-only';
import { z } from 'zod';
import { DAILY_BUDGET_USD, MAX_RUNNING } from './policy';

// Read-only runtime overrides from Vercel Global Config (item `sandbox`).
// Lets the owner flip the kill switch or change caps without a redeploy.
// Never throws: any failure falls back to the policy defaults.

export interface SandboxConfig {
  enabled: boolean;
  maxRunning: number;
  dailyBudgetUsd: number;
  open: boolean;
}

const ConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    maxRunning: z.number().int().min(0).max(1000).optional(),
    dailyBudgetUsd: z.number().min(0).max(100_000).optional(),
    open: z.boolean().optional(),
  })
  .passthrough();

export const CONFIG_TTL_MS = 30_000;

export function defaultConfig(): SandboxConfig {
  return { enabled: true, maxRunning: MAX_RUNNING, dailyBudgetUsd: DAILY_BUDGET_USD, open: false };
}

let cache: { value: SandboxConfig; at: number } | null = null;
let inflight: Promise<SandboxConfig> | null = null;

async function load(): Promise<SandboxConfig> {
  const base = defaultConfig();
  if (!process.env.GLOBAL_CONFIG && !process.env.EDGE_CONFIG) return base;
  try {
    const { get } = await import('@vercel/global-config');
    const raw = await get('sandbox');
    if (raw == null) return base;
    const parsed = ConfigSchema.safeParse(raw);
    if (!parsed.success) {
      console.warn('[sandbox-config] ignoring invalid `sandbox` item');
      return base;
    }
    return {
      enabled: parsed.data.enabled ?? base.enabled,
      maxRunning: parsed.data.maxRunning ?? base.maxRunning,
      dailyBudgetUsd: parsed.data.dailyBudgetUsd ?? base.dailyBudgetUsd,
      open: parsed.data.open ?? base.open,
    };
  } catch {
    console.warn('[sandbox-config] Global Config read failed; using defaults');
    return base;
  }
}

/** Effective config, memoized for CONFIG_TTL_MS. */
export async function getSandboxConfig(now = Date.now()): Promise<SandboxConfig> {
  if (cache && now - cache.at < CONFIG_TTL_MS) return cache.value;
  if (!inflight) {
    inflight = load()
      .then((value) => {
        cache = { value, at: Date.now() };
        return value;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** Tests only. */
export function resetSandboxConfigCache(): void {
  cache = null;
  inflight = null;
}
