// Small, dependency-free hashing for cache keys, step ids and quote hashes.
// FNV-1a is not cryptographic: it keys caches and detects stale quotes; it is
// never used for anything an attacker could profit from colliding.

/** 32-bit FNV-1a of a string's UTF-16 code units, as 8 hex digits. */
export function fnv1a(input: string, seed = 0x811c9dc5): string {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** 64-bit-ish hash (two independent FNV-1a passes) for cache keys. */
export function hash64(input: string): string {
  return fnv1a(input) + fnv1a(input, 0x050c5d1f);
}

/** JSON with sorted object keys, so equal values always serialise the same. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? 'undefined';
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = sortKeys(v);
    }
    return out;
  }
  return value;
}

/** Hash of any JSON-able parts, order-sensitive. */
export function hashOf(...parts: unknown[]): string {
  return hash64(canonicalJson(parts));
}

/** Deterministic PRNG (mulberry32) for the VM's Math.random and test jitter. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedFrom(text: string): number {
  return parseInt(fnv1a(text), 16) >>> 0;
}
