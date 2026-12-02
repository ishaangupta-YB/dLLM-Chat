'use client';
// Whether Browser / Desktop can run for this user, from the cached
// /api/sandbox/status response and the BYOK keys. Status is fetched lazily
// (when the Computer menu first opens) and refreshed when the keys change.
import { useEffect, useRef } from 'react';
import { useByokKeys } from '@/components/integrations/use-keys';
import type { SandboxFeatureStatus } from '@/lib/sandbox/types';
import { useSandboxStore } from '@/lib/store/sandbox-store';

export interface Availability {
  available: boolean;
  /** Short explanation shown under the item. */
  reason?: string;
  /** The fix lives in Settings (keys / access code). */
  settings?: boolean;
}

export function sandboxAvailability(status: SandboxFeatureStatus | null): Availability {
  if (!status || status.enabled) return { available: true };
  switch (status.reason) {
    case 'access_required':
      return { available: false, reason: 'Needs the site access code or your own E2B key', settings: true };
    case 'no_key':
      return { available: false, reason: 'Needs an E2B key', settings: true };
    case 'budget':
      return { available: false, reason: "Today's sandbox budget is used up. Your own E2B key still works.", settings: true };
    case 'kill_switch':
      return { available: false, reason: 'Paused by the site owner for now' };
    default:
      return { available: false, reason: 'Sandboxes are unavailable right now' };
  }
}

export function desktopAvailability(status: SandboxFeatureStatus | null, hasAnthropicKey: boolean): Availability {
  const sandbox = sandboxAvailability(status);
  if (!sandbox.available) return sandbox;
  if (!hasAnthropicKey && status && !status.computerUse) {
    return { available: false, reason: 'Needs an Anthropic key', settings: true };
  }
  return { available: true };
}

/** @param load fetch the status now (e.g. the menu is open). */
export function useComputerStatus(load: boolean) {
  const { keys, ready } = useByokKeys();
  const status = useSandboxStore((s) => s.status);
  const loading = useSandboxStore((s) => s.statusLoading);
  const refreshStatus = useSandboxStore((s) => s.refreshStatus);

  useEffect(() => {
    if (load && ready) void refreshStatus();
  }, [load, ready, refreshStatus]);

  // Keys decide access (E2B key, access code) and computer use (Anthropic key).
  const keySig = `${keys.e2b ?? ''}|${keys.sandboxAccess ?? ''}|${keys.anthropic ?? ''}`;
  const lastSig = useRef<string | null>(null);
  useEffect(() => {
    if (!ready) return;
    const prev = lastSig.current;
    lastSig.current = keySig;
    if (prev === null || prev === keySig) return;
    const s = useSandboxStore.getState();
    s.invalidateStatus();
    if (s.status) void s.refreshStatus({ force: true });
  }, [keySig, ready]);

  return {
    status,
    loading,
    browser: sandboxAvailability(status),
    desktop: desktopAvailability(status, !!keys.anthropic),
  };
}
