// Every sandbox cost and lifetime number lives here (plan.md section 5).
// Runtime overrides (kill switch, caps, budget) come from Global Config via
// lib/sandbox/config.ts; these are the defaults. Safe to import anywhere.

/**
 * code: Vite builder (paused when idle). desktop: browser/computer (killed).
 * android: Gradle builder for Android apps (paused). device: Android 16 phone (killed).
 */
export type SandboxKind = 'code' | 'desktop' | 'android' | 'device';
export const SANDBOX_KINDS: readonly SandboxKind[] = ['code', 'desktop', 'android', 'device'];

const MIN = 60_000;
const HOUR = 60 * MIN;

export interface KindPolicy {
  /** E2B template alias, overridable by env (E2B_TEMPLATE_VITE / E2B_TEMPLATE_DESKTOP). */
  templateEnv: string;
  defaultTemplate: string;
  /** Idle timeout passed as timeoutMs and re-applied by every heartbeat. */
  idleMs: number;
  /** What E2B does when the idle timer fires. */
  onTimeout: 'pause' | 'kill';
  /** Paused sandboxes are deleted by E2B after this long (null: killed, never paused). */
  pausedRetentionMs: number | null;
  /** Continuous runtime cap per run, enforced by heartbeat and the reaper. */
  hardCapMs: number;
  /** Per owner, running at once. */
  perOwnerRunning: number;
  /** Ports reachable through the public sandbox URL. */
  publicPort: number;
}

export const POLICY: Record<SandboxKind, KindPolicy> = {
  code: {
    templateEnv: 'E2B_TEMPLATE_VITE',
    defaultTemplate: 'dllm-vite-react',
    idleMs: 10 * MIN,
    onTimeout: 'pause',
    pausedRetentionMs: 7 * 24 * HOUR,
    hardCapMs: 45 * MIN,
    perOwnerRunning: 1,
    publicPort: 5173,
  },
  desktop: {
    templateEnv: 'E2B_TEMPLATE_DESKTOP',
    defaultTemplate: 'dllm-desktop',
    idleMs: 5 * MIN,
    onTimeout: 'kill',
    pausedRetentionMs: null,
    hardCapMs: 20 * MIN,
    perOwnerRunning: 1,
    publicPort: 6080,
  },
  android: {
    templateEnv: 'E2B_TEMPLATE_ANDROID_BUILDER',
    defaultTemplate: 'dllm-android-builder',
    idleMs: 10 * MIN,
    onTimeout: 'pause',
    pausedRetentionMs: 3 * 24 * HOUR,
    hardCapMs: 45 * MIN,
    perOwnerRunning: 1,
    publicPort: 0,
  },
  device: {
    templateEnv: 'E2B_TEMPLATE_ANDROID_DEVICE',
    defaultTemplate: 'android-16',
    idleMs: 5 * MIN,
    onTimeout: 'kill',
    pausedRetentionMs: null,
    hardCapMs: 30 * MIN,
    perOwnerRunning: 1,
    publicPort: 8090,
  },
};

/** Global running sandboxes across all owners (Hobby allows 10; keep headroom). */
export const MAX_RUNNING = 6;
/** Running server-key sandboxes per caller network (IP), across owner ids (an Android session uses two). */
export const MAX_PER_CLIENT = 3;
/** Per-owner create bucket: CREATE_BURST creates per CREATE_WINDOW_MS. */
export const CREATE_BURST = 3;
export const CREATE_WINDOW_MS = 10 * MIN;
/** Client heartbeat cadence while the tab is visible. */
export const HEARTBEAT_MS = 60_000;
/** Hidden this long, the client releases the sandbox. */
export const HIDDEN_RELEASE_MS = 2 * MIN;
/** Default daily spend ceiling (USD) tracked from webhook events. */
export const DAILY_BUDGET_USD = 5;

/** E2B list price, per second while running. */
export const PRICE = { vcpuHour: 0.0504, gibHour: 0.0162 } as const;

/** Resources the templates are built with (and used for cost estimates). */
export const RESOURCES: Record<SandboxKind, { cpuCount: number; memoryMB: number }> = {
  code: { cpuCount: 2, memoryMB: 2048 },
  desktop: { cpuCount: 2, memoryMB: 4096 },
  android: { cpuCount: 4, memoryMB: 6144 },
  device: { cpuCount: 8, memoryMB: 4096 },
};

/** USD for a run of `seconds` with the given resources. */
export function estimateCostUsd(seconds: number, cpuCount: number, memoryMB: number): number {
  const hours = Math.max(0, seconds) / 3600;
  return hours * (cpuCount * PRICE.vcpuHour + (memoryMB / 1024) * PRICE.gibHour);
}

/** Metadata app tag; the reaper only touches sandboxes carrying it. */
export const APP_TAG = 'dllm-chat';
export const METADATA_VERSION = '1';

/** Agent step budgets (plan.md section 8). */
export const STEPS = { orchestrator: 8, browser: 25, computer: 30, code: 30, android: 40 } as const;
