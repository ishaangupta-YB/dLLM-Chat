'use client';
// Keeps a sandbox alive only while a visible tab uses it (plan.md section 5):
// heartbeat every HEARTBEAT_MS while visible; hidden for HIDDEN_RELEASE_MS or
// pagehide -> beacon release (pause code / kill desktop).
import { useEffect, useRef } from 'react';
import { beaconRelease, sandboxFetch, SandboxApiError } from './client-api';
import { HEARTBEAT_MS, HIDDEN_RELEASE_MS } from './policy';

export interface LifecycleTarget {
  id: string;
  token: string;
}

export interface LifecycleCallbacks {
  /** Server paused/killed it (hard cap, idle) or it is gone (404). */
  onEnded?: (status: 'paused' | 'killed', message?: string) => void;
  onExpires?: (expiresAt: number) => void;
}

export function useSandboxLifecycle(target: LifecycleTarget | null, cb: LifecycleCallbacks = {}) {
  const cbRef = useRef(cb);
  useEffect(() => {
    cbRef.current = cb;
  });

  useEffect(() => {
    if (!target) return;
    const { id, token } = target;
    let stopped = false;
    let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
    let released = false;

    const beat = async () => {
      if (stopped || document.visibilityState !== 'visible') return;
      try {
        const r = await sandboxFetch<{ status: 'ready' | 'paused' | 'killed'; expiresAt?: number; message?: string }>('heartbeat', {
          sandboxId: id,
          token,
        });
        if (r.expiresAt) cbRef.current.onExpires?.(r.expiresAt);
        if (r.status !== 'ready') {
          stopped = true;
          cbRef.current.onEnded?.(r.status, r.message);
        }
      } catch (err) {
        if (err instanceof SandboxApiError && err.status === 404) {
          stopped = true;
          cbRef.current.onEnded?.('killed', 'The sandbox is gone.');
        }
      }
    };

    const release = () => {
      if (released) return;
      released = true;
      stopped = true;
      beaconRelease(id, token);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenTimer = setTimeout(release, HIDDEN_RELEASE_MS);
      } else {
        if (hiddenTimer) clearTimeout(hiddenTimer);
        hiddenTimer = null;
        if (!released) void beat();
      }
    };

    void beat();
    const interval = setInterval(beat, HEARTBEAT_MS);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', release);
    return () => {
      stopped = true;
      clearInterval(interval);
      if (hiddenTimer) clearTimeout(hiddenTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', release);
    };
  }, [target?.id, target?.token]); // eslint-disable-line react-hooks/exhaustive-deps
}
