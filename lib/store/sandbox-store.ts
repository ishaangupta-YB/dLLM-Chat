'use client';

// Transient sandbox state for this tab (never persisted): the desktop / code
// SandboxRef each conversation owns (tokens and stream URLs stay in memory),
// the cached feature status from /api/sandbox/status, the side panel and the
// take-over session. Desktop sandboxes are short-lived (5 min idle, 20 min
// cap), so losing them on reload is the intended behaviour.
import { create } from 'zustand';
import { fetchSandboxStatus } from '@/lib/sandbox/client-api';
import { estimateCostUsd, RESOURCES, type SandboxKind } from '@/lib/sandbox/policy';
import type { SandboxFeatureStatus, SandboxRef, SandboxStatus } from '@/lib/sandbox/types';

/** Status responses are reused this long unless forced. */
export const STATUS_TTL_MS = 60_000;
/** Approval tokens are valid this long (lib/agent/approval.ts APPROVAL_TTL_MS). */
export const APPROVAL_TTL_MS = 10 * 60_000;

export interface ConversationSandboxes {
  desktop?: SandboxRef;
  code?: SandboxRef;
}

export interface TakeoverState {
  conversationId: string;
  sandboxId: string;
  /** Interactive noVNC URL from /api/sandbox/connect (interactive: true). */
  url?: string;
  phase: 'connecting' | 'active' | 'error';
  error?: string;
}

interface SandboxState {
  byConversation: Record<string, ConversationSandboxes>;
  status: SandboxFeatureStatus | null;
  statusAt: number;
  statusLoading: boolean;
  statusError: string | null;
  /** Conversation whose desktop is shown in the side panel (null: closed). */
  panelConversationId: string | null;
  takeover: TakeoverState | null;
  /** Approval screenshots by approval id (kept out of localStorage). */
  screenshots: Record<string, string>;

  /** Insert or replace a ref (from a `sandbox` event with a token, or /create). */
  setRef: (conversationId: string, ref: SandboxRef) => void;
  /** Patch the ref with this id, wherever it lives. Returns false if unknown. */
  updateById: (sandboxId: string, patch: Partial<SandboxRef>) => boolean;
  /** Mark a sandbox as gone (killed / paused by the server, 404, stop). */
  markEnded: (sandboxId: string, status?: Extract<SandboxStatus, 'paused' | 'killed' | 'error'>) => void;
  removeConversation: (conversationId: string) => void;

  refreshStatus: (opts?: { force?: boolean }) => Promise<SandboxFeatureStatus | null>;
  invalidateStatus: () => void;

  openPanel: (conversationId: string) => void;
  closePanel: () => void;
  setTakeover: (t: TakeoverState | null) => void;
  setScreenshot: (approvalId: string, dataUrl: string) => void;
}

let inflight: Promise<SandboxFeatureStatus | null> | null = null;

export const useSandboxStore = create<SandboxState>()((set, get) => ({
  byConversation: {},
  status: null,
  statusAt: 0,
  statusLoading: false,
  statusError: null,
  panelConversationId: null,
  takeover: null,
  screenshots: {},

  setRef: (conversationId, ref) =>
    set((s) => ({
      byConversation: {
        ...s.byConversation,
        [conversationId]: { ...s.byConversation[conversationId], [ref.kind]: { ...ref, conversationId } },
      },
    })),

  updateById: (sandboxId, patch) => {
    const found = findRef(get().byConversation, sandboxId);
    if (!found) return false;
    const { conversationId, kind, ref } = found;
    set((s) => ({
      byConversation: {
        ...s.byConversation,
        [conversationId]: { ...s.byConversation[conversationId], [kind]: { ...ref, ...patch, id: ref.id, kind } },
      },
    }));
    return true;
  },

  markEnded: (sandboxId, status = 'killed') => {
    // The stream URL grants control: drop it as soon as the sandbox is gone.
    get().updateById(sandboxId, { status, streamUrl: undefined });
    const t = get().takeover;
    if (t?.sandboxId === sandboxId) set({ takeover: null });
  },

  removeConversation: (conversationId) =>
    set((s) => {
      if (!s.byConversation[conversationId]) return s;
      const rest = { ...s.byConversation };
      delete rest[conversationId];
      return { byConversation: rest };
    }),

  refreshStatus: async (opts = {}) => {
    const s = get();
    if (!opts.force && s.status && Date.now() - s.statusAt < STATUS_TTL_MS) return s.status;
    if (inflight) return inflight;
    set({ statusLoading: true });
    inflight = fetchSandboxStatus()
      .then((status) => {
        set({ status, statusAt: Date.now(), statusLoading: false, statusError: null });
        return status;
      })
      .catch((err: unknown) => {
        set({ statusLoading: false, statusError: (err as Error)?.message || 'Could not check sandbox status.' });
        return null;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  },

  invalidateStatus: () => set({ statusAt: 0 }),

  openPanel: (conversationId) => set({ panelConversationId: conversationId }),
  closePanel: () => set({ panelConversationId: null }),
  setTakeover: (takeover) => set({ takeover }),
  setScreenshot: (approvalId, dataUrl) => {
    // Only inline images; keep at most 8 in memory.
    if (!/^data:image\/(png|jpeg|webp);base64,/.test(dataUrl)) return;
    set((s) => {
      const entries = Object.entries(s.screenshots).slice(-7);
      return { screenshots: { ...Object.fromEntries(entries), [approvalId]: dataUrl } };
    });
  },
}));

/* --------------------------------------------------------------- helpers */

export function findRef(
  map: Record<string, ConversationSandboxes>,
  sandboxId: string,
): { conversationId: string; kind: SandboxKind; ref: SandboxRef } | null {
  for (const [conversationId, c] of Object.entries(map)) {
    if (c.desktop?.id === sandboxId) return { conversationId, kind: 'desktop', ref: c.desktop };
    if (c.code?.id === sandboxId) return { conversationId, kind: 'code', ref: c.code };
  }
  return null;
}

export const isRunning = (ref: SandboxRef | undefined): ref is SandboxRef =>
  !!ref && (ref.status === 'starting' || ref.status === 'ready');

/** Desktop ref the next /api/chat request should reuse (only while alive). */
export function desktopForRequest(conversationId: string): { id: string; token: string } | undefined {
  const ref = useSandboxStore.getState().byConversation[conversationId]?.desktop;
  return isRunning(ref) && ref.token ? { id: ref.id, token: ref.token } : undefined;
}

/** Every running sandbox of this tab, oldest first. */
export function runningRefs(map: Record<string, ConversationSandboxes>): SandboxRef[] {
  const out: SandboxRef[] = [];
  for (const c of Object.values(map)) {
    if (isRunning(c.desktop)) out.push(c.desktop);
    if (isRunning(c.code)) out.push(c.code);
  }
  return out.sort((a, b) => a.startedAt - b.startedAt);
}

/** Elapsed seconds since the oldest running sandbox started, and estimated USD for all of them. */
export function liveSummary(refs: SandboxRef[], now: number): { seconds: number; costUsd: number } {
  if (!refs.length) return { seconds: 0, costUsd: 0 };
  let costUsd = 0;
  for (const r of refs) {
    const secs = Math.max(0, (now - r.startedAt) / 1000);
    const res = RESOURCES[r.kind];
    costUsd += estimateCostUsd(secs, res.cpuCount, res.memoryMB);
  }
  return { seconds: Math.max(0, Math.floor((now - refs[0].startedAt) / 1000)), costUsd };
}

export function formatElapsed(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m % 60)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

export function formatCost(usd: number): string {
  if (usd <= 0) return '$0.00';
  if (usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

/* ------------------------------------------------------------- approvals */

// When each approval token was first seen in this tab (fallback when the
// token's payload cannot be read).
const seenAt = new Map<string, number>();

export function noteApprovalSeen(token: string, at = Date.now()): void {
  if (token && !seenAt.has(token)) seenAt.set(token, at);
}

/**
 * Expiry of an approval token. The payload is base64url JSON with `exp`
 * (lib/agent/approval.ts); reading it needs no secret, and the server still
 * verifies the signature. Falls back to first-seen + 10 minutes.
 */
export function approvalExpiresAt(token: string): number | null {
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot > 0) {
    try {
      const b64 = token.slice(0, dot).replace(/-/g, '+').replace(/_/g, '/');
      const json = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))) as { exp?: unknown };
      if (typeof json.exp === 'number' && Number.isFinite(json.exp)) return json.exp;
    } catch {
      /* fall through */
    }
  }
  const seen = seenAt.get(token);
  return seen ? seen + APPROVAL_TTL_MS : null;
}

/** Empty tokens (reloaded cards) and tokens past their expiry can no longer resume. */
export function isApprovalExpired(token: string, now = Date.now()): boolean {
  if (!token) return true;
  const exp = approvalExpiresAt(token);
  return exp !== null && exp <= now;
}
