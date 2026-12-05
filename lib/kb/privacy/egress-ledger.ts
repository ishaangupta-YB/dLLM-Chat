// The privacy ledger (report §2): every server call that carries document
// text is recorded with its purpose, model, exact characters sent, document
// ids and redaction count. The metering is done at the single egress point
// (lib/kb/rlm/gateway.ts meterGateway) by scanning outgoing payloads for the
// <doc ... docs=".." trust="untrusted"> segments produced by spotlight.ts, so
// nothing that leaves the device can bypass it.
import { findDocSegments } from '../guard/spotlight';

export interface EgressRecord {
  id: string;
  at: number;
  /** Gate id, 'root-step', 'llm', 'llm_map', 'rlm', ... */
  purpose: string;
  model?: string;
  /** Characters of document text in this call. */
  chars: number;
  docIds: string[];
  snippets: number;
  redactions: number;
  /** Exact document text sent (for the disclosure's "show exact text"). */
  text: string;
}

export interface EgressSink {
  put(record: EgressRecord & { runId: string }): Promise<void> | void;
}

export class EgressLedger {
  private records: EgressRecord[] = [];
  private listeners = new Set<(r: EgressRecord) => void>();
  private seq = 0;
  private readonly now: () => number;
  private readonly runId: string;
  private readonly sink?: EgressSink;

  constructor(opts: { runId?: string; now?: () => number; sink?: EgressSink } = {}) {
    this.runId = opts.runId ?? 'run';
    this.now = opts.now ?? (() => Date.now());
    this.sink = opts.sink;
  }

  onRecord(fn: (r: EgressRecord) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Meter a payload: records only when it carries document text. Returns the chars metered. */
  meter(payload: string, info: { purpose: string; model?: string; redactions?: number }): number {
    const segs = findDocSegments(payload);
    if (!segs.length) return 0;
    const chars = segs.reduce((n, s) => n + s.text.length, 0);
    const docIds = [...new Set(segs.flatMap((s) => s.docIds))];
    this.record({ purpose: info.purpose, model: info.model, chars, docIds, snippets: segs.length, redactions: info.redactions ?? 0, text: segs.map((s) => s.text).join('\n---\n') });
    return chars;
  }

  record(r: Omit<EgressRecord, 'id' | 'at'>): EgressRecord {
    const rec: EgressRecord = { ...r, id: `${this.runId}:x${++this.seq}`, at: this.now() };
    this.records.push(rec);
    void this.sink?.put({ ...rec, runId: this.runId });
    for (const fn of this.listeners) fn(rec);
    return rec;
  }

  get total(): number {
    return this.records.reduce((n, r) => n + r.chars, 0);
  }

  entries(): readonly EgressRecord[] {
    return this.records;
  }

  /** "Sent to Mercury: 3 snippets, 1,240 characters from 2 documents". */
  disclosure(providerName = 'the model provider'): string {
    if (!this.records.length) return `Nothing from your documents was sent to ${providerName}.`;
    const snippets = this.records.reduce((n, r) => n + r.snippets, 0);
    const docs = new Set(this.records.flatMap((r) => r.docIds)).size;
    const chars = this.total.toLocaleString('en-US');
    return `Sent to ${providerName}: ${snippets} snippet${snippets === 1 ? '' : 's'}, ${chars} characters from ${docs} document${docs === 1 ? '' : 's'}.`;
  }
}
