// Storage durability helpers (report §2): ask for persistent storage after the
// first upload, and show usage/quota before large imports. Safari evicts
// script-written storage after seven days without user interaction unless
// the origin is persisted. All helpers are no-ops (null/false) outside a browser.

interface StorageManagerLike {
  persist?: () => Promise<boolean>;
  persisted?: () => Promise<boolean>;
  estimate?: () => Promise<{ usage?: number; quota?: number }>;
}

function storageManager(): StorageManagerLike | undefined {
  return (globalThis as { navigator?: { storage?: StorageManagerLike } }).navigator?.storage;
}

/** Ask the browser to keep the KB's storage. Resolves true when granted (or already persisted). */
export async function requestPersistence(): Promise<boolean> {
  const sm = storageManager();
  try {
    if (await sm?.persisted?.()) return true;
    return (await sm?.persist?.()) ?? false;
  } catch {
    return false;
  }
}

export async function isPersisted(): Promise<boolean> {
  try {
    return (await storageManager()?.persisted?.()) ?? false;
  } catch {
    return false;
  }
}

export interface StorageEstimate {
  usage: number;
  quota: number;
  /** usage / quota, 0..1 */
  fraction: number;
  persisted: boolean;
}

export async function storageEstimate(): Promise<StorageEstimate | null> {
  const sm = storageManager();
  if (!sm?.estimate) return null;
  try {
    const { usage = 0, quota = 0 } = await sm.estimate();
    return { usage, quota, fraction: quota > 0 ? usage / quota : 0, persisted: await isPersisted() };
  } catch {
    return null;
  }
}

/** Whether `bytes` more would fit, keeping `headroom` (fraction of quota) free. Unknown quota → true. */
export async function hasRoomFor(bytes: number, headroom = 0.1): Promise<boolean> {
  const est = await storageEstimate();
  if (!est || !est.quota) return true;
  return est.usage + bytes <= est.quota * (1 - headroom);
}
