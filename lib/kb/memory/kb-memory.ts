// KB-scoped memory: notes shared across chats on the same library, read-only
// to the root agent. Writes happen only through G13 capture at turn end
// (lib/kb/decide/gates.ts), which proposes ≤3 notes that point back at
// evidence; this avoids memory poisoning from one bad turn.
import { tokenize } from '../index/tokenize';

export interface KbNote {
  /** Library key: sorted collection ids joined by ','. */
  library: string;
  key: string;
  /** ≤200 chars. */
  text: string;
  /** Evidence spans the note rests on. */
  spans: { docId: string; start: number; end: number }[];
  updatedAt: number;
}

export interface KbMemoryStore {
  list(library: string): Promise<KbNote[]>;
  put(note: KbNote): Promise<void>;
  remove(library: string, key: string): Promise<void>;
}

export class MemoryKbMemoryStore implements KbMemoryStore {
  private notes = new Map<string, KbNote>();
  async list(library: string) {
    return [...this.notes.values()].filter((n) => n.library === library).map((n) => structuredClone(n));
  }
  async put(note: KbNote) {
    this.notes.set(`${note.library}\u0000${note.key}`, structuredClone(note));
  }
  async remove(library: string, key: string) {
    this.notes.delete(`${library}\u0000${key}`);
  }
}

export const libraryKey = (collectionIds: readonly string[]) => [...collectionIds].sort().join(',') || '*';

/** Notes relevant to a question (term overlap), capped to `limit`. */
export async function recallKbNotes(store: KbMemoryStore | undefined, library: string, question: string, limit = 8): Promise<KbNote[]> {
  if (!store) return [];
  const q = new Set(tokenize(question));
  return (await store.list(library))
    .map((n) => ({ n, s: tokenize(`${n.key} ${n.text}`).filter((t) => q.has(t)).length }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map((x) => x.n);
}

/** Apply a G13 capture: upsert notes (text capped), drop superseded keys. */
export async function applyCapture(
  store: KbMemoryStore,
  library: string,
  capture: { notes: { key: string; text: string; spans: KbNote['spans'] }[]; supersedes: string[] },
  now = Date.now(),
): Promise<number> {
  for (const key of capture.supersedes) await store.remove(library, key);
  let n = 0;
  for (const note of capture.notes.slice(0, 3)) {
    if (!note.spans.length) continue; // every note must point back at evidence
    await store.put({ library, key: note.key.slice(0, 64), text: note.text.slice(0, 200), spans: note.spans, updatedAt: now });
    n++;
  }
  return n;
}
