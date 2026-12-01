'use client';
// Browser side of the sandbox routes: anonymous owner id, auth headers,
// typed fetch, and beacon release. Keys come from the BYOK keys store and are
// never put in URLs.
import { nanoid } from 'nanoid';
import { useKeysStore } from '@/lib/store/keys-store';
import { SANDBOX_HEADERS, type SandboxFeatureStatus } from './types';

export const OWNER_STORAGE_KEY = 'dllm-chat:owner';
let memOwner: string | null = null;

/** Anonymous owner id (nanoid 32) kept in localStorage; never exported with chats. */
export function getOwnerId(): string {
  if (memOwner) return memOwner;
  try {
    const v = localStorage.getItem(OWNER_STORAGE_KEY);
    if (v && /^[A-Za-z0-9_-]{32,64}$/.test(v)) return (memOwner = v);
    const id = nanoid(32);
    localStorage.setItem(OWNER_STORAGE_KEY, id);
    return (memOwner = id);
  } catch {
    return (memOwner = nanoid(32));
  }
}

export function sandboxHeaders(): Record<string, string> {
  const { keys } = useKeysStore.getState();
  const h: Record<string, string> = { [SANDBOX_HEADERS.owner]: getOwnerId() };
  if (keys.sandboxAccess) h[SANDBOX_HEADERS.access] = keys.sandboxAccess;
  if (keys.e2b) h[SANDBOX_HEADERS.e2bKey] = keys.e2b;
  return h;
}

export class SandboxApiError extends Error {
  constructor(message: string, public status: number, public code: string) {
    super(message);
  }
}

export async function sandboxFetch<T>(route: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`/api/sandbox/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...sandboxHeaders() },
    body: JSON.stringify(body ?? {}),
    signal,
    cache: 'no-store',
  });
  const json = (await res.json().catch(() => null)) as { error?: { message?: string; code?: string } } | null;
  if (!res.ok) {
    throw new SandboxApiError(json?.error?.message ?? `Request failed (${res.status}).`, res.status, json?.error?.code ?? 'error');
  }
  return json as T;
}

export const fetchSandboxStatus = (signal?: AbortSignal) => sandboxFetch<SandboxFeatureStatus>('status', {}, signal);

/** Fire-and-forget release that survives tab close (sendBeacon cannot set headers). */
export function beaconRelease(sandboxId: string, token: string, kill = false): void {
  const { keys } = useKeysStore.getState();
  const payload = JSON.stringify({
    sandboxId,
    token,
    kill,
    auth: { owner: getOwnerId(), access: keys.sandboxAccess, e2bKey: keys.e2b },
  });
  try {
    if (navigator.sendBeacon?.('/api/sandbox/release', new Blob([payload], { type: 'text/plain' }))) return;
  } catch {
    /* fall through */
  }
  void fetch('/api/sandbox/release', { method: 'POST', body: payload, keepalive: true, headers: { 'Content-Type': 'text/plain' } }).catch(() => {});
}
