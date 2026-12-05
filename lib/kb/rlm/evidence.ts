// Evidence ledger and stuck-in-the-haystack detection (report §2):
//   duplicate action   normalised code and (fn, canonicalArgs) hashes; a repeat
//                      is served from cache, a second code repeat trips stuck:repeat
//   no novelty         no new spans, docs, variables or citations for 2 turns
//                      nudges, 3 turns forces the final turn
//   oscillation        A→B→A→B over the last four turn signatures
//   runaway            see text.ts looksRunaway (used on streamed replies)
import type { DocId, EvidenceEntry } from '../contracts';
import { canonicalJson, hashOf } from './hash';
import { normalizeCode } from './text';

const QUOTE_CAP = 300;

export class EvidenceLedger {
  private entries = new Map<string, EvidenceEntry>();
  private docs = new Set<DocId>();
  private turnNew = { spans: 0, docs: 0, vars: 0, citations: 0 };
  private listeners = new Set<(e: EvidenceEntry) => void>();

  onEntry(fn: (e: EvidenceEntry) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Record a span the agent has seen (read, hit, neighbor). Dedup by (docId, start, end). */
  add(span: { docId: DocId; start: number; end: number; text: string }, step: number, claim?: string): EvidenceEntry | null {
    const key = `${span.docId}:${span.start}:${span.end}`;
    if (this.entries.has(key)) return null;
    const entry: EvidenceEntry = {
      eid: `e${this.entries.size + 1}`,
      docId: span.docId,
      start: span.start,
      end: span.end,
      quote: span.text.length > QUOTE_CAP ? `${span.text.slice(0, QUOTE_CAP - 1)}…` : span.text,
      foundAtStep: step,
      ...(claim ? { claim } : {}),
    };
    this.entries.set(key, entry);
    this.turnNew.spans++;
    if (!this.docs.has(span.docId)) {
      this.docs.add(span.docId);
      this.turnNew.docs++;
    }
    for (const fn of this.listeners) fn(entry);
    return entry;
  }

  noteVars(n: number): void {
    this.turnNew.vars += n;
  }

  noteCitation(): void {
    this.turnNew.citations++;
  }

  /** Close the turn; returns how much was new in it. */
  endTurn(): { spans: number; docs: number; vars: number; citations: number; total: number } {
    const n = this.turnNew;
    this.turnNew = { spans: 0, docs: 0, vars: 0, citations: 0 };
    return { ...n, total: n.spans + n.docs + n.vars + n.citations };
  }

  get size(): number {
    return this.entries.size;
  }

  get docCount(): number {
    return this.docs.size;
  }

  all(): EvidenceEntry[] {
    return [...this.entries.values()];
  }
}

/** Canonical signature of one primitive call. */
export function callSignature(fn: string, args: unknown): string {
  return hashOf(fn, canonicalJson(args));
}

export interface CachedTurn {
  turn: number;
  observation: string;
  signature: string;
}

/** Tracks repeated code, repeated calls (with a result cache) and oscillation. */
export class ActionTracker {
  private codes = new Map<string, CachedTurn>();
  private calls = new Map<string, unknown>();
  private signatures: string[] = [];
  codeRepeats = 0;

  codeKey(code: string): string {
    return hashOf('code', normalizeCode(code));
  }

  /** Earlier turn with the same normalised code, if any. */
  seenCode(code: string): CachedTurn | undefined {
    return this.codes.get(this.codeKey(code));
  }

  rememberCode(code: string, entry: CachedTurn): void {
    const k = this.codeKey(code);
    if (!this.codes.has(k)) this.codes.set(k, entry);
  }

  /** Cached result of an identical earlier primitive call. */
  cachedCall(sig: string): { hit: boolean; value?: unknown } {
    return this.calls.has(sig) ? { hit: true, value: this.calls.get(sig) } : { hit: false };
  }

  storeCall(sig: string, value: unknown): void {
    this.calls.set(sig, value);
  }

  /** Record a turn signature; true when the last four form A→B→A→B. */
  pushSignature(sig: string): boolean {
    this.signatures.push(sig);
    return isOscillating(this.signatures);
  }

  get history(): readonly string[] {
    return this.signatures;
  }
}

export function isOscillating(sigs: readonly string[]): boolean {
  if (sigs.length < 4) return false;
  const [a, b, c, d] = sigs.slice(-4);
  return a !== b && a === c && b === d;
}

/** Turn signature: the ordered primitive calls of the turn, or its code when it made none. */
export function turnSignature(callSigs: readonly string[], code: string): string {
  return callSigs.length ? hashOf('calls', callSigs) : hashOf('code', normalizeCode(code));
}

/** Novelty bookkeeping across turns: nudge after 2 empty turns, force the end after 3. */
export class NoveltyTracker {
  streak = 0;
  update(newItems: number): 'ok' | 'nudge' | 'final' {
    this.streak = newItems > 0 ? 0 : this.streak + 1;
    if (this.streak >= 3) return 'final';
    if (this.streak >= 2) return 'nudge';
    return 'ok';
  }
}
