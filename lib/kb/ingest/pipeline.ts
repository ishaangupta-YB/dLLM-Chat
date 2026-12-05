// Ingestion pipeline: bytes → record → parse → canon → chunks → BM25 shard →
// summary, with status transitions written to the store before each phase
// so a reload can resume (resumePending). Runs in the ingest worker; also
// callable in-process (tests, Node benchmarks).
//
//   queued → parsing → [ocr] → indexing → ready      (or error)
//
// Stored per document (segments are dropped with the doc by deleteDoc):
//   orig/<docId>        original bytes (written before the record, for resume)
//   canon               canonical text + blocks (KbStore.putCanon)
//   bm25:<docId>        binary BM25 shard (encodeBm25Shard(buildBm25Shard(canon)), lib/kb/index/shard.ts)
//   meta:<docId>        JSON {v, pipelineVersion, pages, pageSizes, pageInfo, warnings, ocr}
//   ocrpage:<docId>:<n> per-page OCR checkpoints while ingesting (deleted when done)
import { buildCanon } from '../canon';
import { PIPELINE_VERSION, type DocStatus, type IngestFile, type IngestProgress, type KbDocRecord, type KbStore, type ParsedDoc, type Parser } from '../contracts';
import { bm25SegmentName, buildBm25Shard, encodeBm25Shard } from '../index/shard';
import type { DocId } from '../types';
import type { OcrPageResult } from './ocr';
import type { PageCheckpoint, PageInfo, PdfParseOptions } from './pdf';
import { detectFormat, parserFor, type DocFormat } from './router';
import { docSummary, docTitle } from './summary';

export const MAX_INGEST_BYTES = 512 * 1024 * 1024;

/** Statuses resume() re-runs. `embedding` belongs to the KB service (WS-C) and is left alone. */
export const RESUMABLE_STATUSES: ReadonlySet<DocStatus> = new Set(['queued', 'parsing', 'ocr', 'indexing']);

export interface IngestOptions {
  onProgress?: (p: IngestProgress) => void;
  signal?: AbortSignal;
  ocr?: 'auto' | 'off' | 'force';
  /** Called once the record exists (the worker maps docId → AbortController for cancel). */
  onRecord?: (rec: KbDocRecord) => void;
  /** Re-ingest even when a ready, current record with the same content exists. */
  force?: boolean;
  /** Parser overrides by format (tests). */
  parsers?: Partial<Record<DocFormat, Parser>>;
  maxBytes?: number;
  now?: () => number;
  /** Deterministic doc id from the content hash (evaluation record/replay). Default: random. */
  docId?: (sha256: string, file: IngestFile) => DocId;
}

export class IngestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IngestError';
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes.slice().buffer as ArrayBuffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function newDocId(): DocId {
  const bytes = new Uint8Array(10);
  globalThis.crypto.getRandomValues(bytes);
  const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
  let s = 'd';
  for (const b of bytes) s += alphabet[b & 31];
  return s;
}

// One run per document and per (collection, content) at a time, per store.
const docRuns = new WeakMap<KbStore, Map<string, Promise<KbDocRecord>>>();
function once(store: KbStore, key: string, run: () => Promise<KbDocRecord>): Promise<KbDocRecord> {
  let m = docRuns.get(store);
  if (!m) docRuns.set(store, (m = new Map()));
  const running = m.get(key);
  if (running) return running;
  const p = run().finally(() => m!.delete(key));
  m.set(key, p);
  return p;
}

const isDone = (d: KbDocRecord) => (d.status === 'ready' || d.status === 'embedding') && d.pipelineVersion === PIPELINE_VERSION;

/**
 * Ingest one file into a collection. Same content already ingested in the
 * collection → returns that record (dedup by sha256). Unsupported or binary
 * files resolve to an unsaved record with status 'error' and the reason.
 * Never throws for parse failures: the record ends in 'error' with a message.
 */
export async function ingestFile(store: KbStore, file: IngestFile, collectionId: string, opts: IngestOptions = {}): Promise<KbDocRecord> {
  const bytes = new Uint8Array(file.bytes);
  const sha = await sha256Hex(bytes);
  return once(store, `sha:${collectionId}:${sha}`, async () => {
    const now = opts.now ?? Date.now;
    const existing = await store.findBySha(collectionId, sha);
    if (existing && isDone(existing) && !opts.force) {
      opts.onRecord?.(existing);
      opts.onProgress?.({ docId: existing.id, name: existing.name, status: existing.status, done: 1, total: 1, message: 'already in the collection' });
      return existing;
    }
    const decision = detectFormat(bytes, file.name, file.mime);
    const max = opts.maxBytes ?? MAX_INGEST_BYTES;
    const t = now();
    const rec: KbDocRecord = {
      id: existing?.id ?? opts.docId?.(sha, file) ?? newDocId(),
      collectionId,
      name: file.name,
      mime: decision.ok ? (file.mime && file.mime !== 'application/octet-stream' ? file.mime : decision.mime) : file.mime || 'application/octet-stream',
      format: decision.ok ? decision.format : 'text',
      bytes: bytes.length,
      sha256: sha,
      createdAt: existing?.createdAt ?? t,
      updatedAt: t,
      status: 'queued',
      chars: 0,
      pipelineVersion: PIPELINE_VERSION,
    };
    const reject = !decision.ok ? decision.reason : bytes.length > max ? `The file is too large (${Math.round(bytes.length / 1048576)} MB; the limit is ${Math.round(max / 1048576)} MB).` : null;
    if (reject) {
      // Not saved: a rejected upload should not clutter the library.
      rec.status = 'error';
      rec.error = reject;
      opts.onProgress?.({ docId: rec.id, name: rec.name, status: 'error', done: 0, total: 1, message: reject });
      return rec;
    }
    await store.putOriginal(rec.id, new Blob([bytes.slice()], { type: rec.mime }));
    await store.putDoc(rec);
    opts.onRecord?.(rec);
    opts.onProgress?.({ docId: rec.id, name: rec.name, status: 'queued', done: 0, total: 1 });
    return once(store, `doc:${rec.id}`, () => runPipeline(store, rec, bytes, opts));
  });
}

/** Re-run every document left in a non-terminal status (e.g. after a reload mid-ingest), oldest first. */
export async function resumePending(store: KbStore, opts: IngestOptions = {}): Promise<KbDocRecord[]> {
  const pending = (await store.listDocs()).filter((d) => RESUMABLE_STATUSES.has(d.status));
  const out: KbDocRecord[] = [];
  for (const d of pending) {
    if (opts.signal?.aborted) break;
    out.push(await reingestDoc(store, d.id, opts));
  }
  return out;
}

/** Re-run the pipeline for a stored document from its original bytes (resume, or a pipelineVersion bump). */
export async function reingestDoc(store: KbStore, docId: DocId, opts: IngestOptions = {}): Promise<KbDocRecord> {
  return once(store, `doc:${docId}`, async () => {
    const rec = await store.getDoc(docId);
    if (!rec) throw new IngestError(`Unknown document ${docId}`);
    opts.onRecord?.(rec);
    const blob = await store.getOriginal(docId);
    if (!blob) {
      rec.status = 'error';
      rec.error = 'The original file is missing; add it again.';
      rec.updatedAt = (opts.now ?? Date.now)();
      await store.putDoc(rec);
      opts.onProgress?.({ docId, name: rec.name, status: 'error', done: 0, total: 1, message: rec.error });
      return rec;
    }
    rec.pipelineVersion = PIPELINE_VERSION;
    return runPipeline(store, rec, new Uint8Array(await blob.arrayBuffer()), opts);
  });
}

function checkpointFor(store: KbStore, docId: DocId): PageCheckpoint {
  const name = (n: number) => `ocrpage:${docId}:${n}`;
  return {
    async get(n) {
      const raw = await store.getSegment(name(n));
      if (typeof raw !== 'string') return undefined;
      try {
        const v = JSON.parse(raw) as { pipelineVersion: number; result: OcrPageResult };
        return v.pipelineVersion === PIPELINE_VERSION ? v.result : undefined;
      } catch {
        return undefined;
      }
    },
    async put(n, result) {
      await store.putSegment(name(n), JSON.stringify({ pipelineVersion: PIPELINE_VERSION, result }));
    },
  };
}

async function runPipeline(store: KbStore, rec: KbDocRecord, bytes: Uint8Array, opts: IngestOptions): Promise<KbDocRecord> {
  const now = opts.now ?? Date.now;
  const { signal } = opts;
  const emit = (done: number, total: number, message?: string) =>
    opts.onProgress?.({ docId: rec.id, name: rec.name, status: rec.status, done, total, ...(message ? { message } : {}) });
  let writes = Promise.resolve();
  const setStatus = async (status: DocStatus) => {
    rec.status = status;
    rec.updatedAt = now();
    await (writes = writes.then(() => store.putDoc({ ...rec })));
    emit(0, 1);
  };

  try {
    signal?.throwIfAborted();
    delete rec.error;
    await setStatus('parsing');
    signal?.throwIfAborted();
    const parser = opts.parsers?.[rec.format] ?? parserFor(rec.format);
    const parseOpts: PdfParseOptions = {
      ocr: opts.ocr ?? 'auto',
      signal,
      onProgress: (done, total, message) => emit(done, total, message),
      onPhase: () => {
        rec.status = 'ocr';
        rec.updatedAt = now();
        writes = writes.then(() => store.putDoc({ ...rec }));
        emit(0, 1);
      },
      checkpoint: checkpointFor(store, rec.id),
    };
    const parsed = (await parser(bytes, rec.name, rec.mime, parseOpts)) as ParsedDoc & { pageInfo?: PageInfo[] };
    await writes;
    signal?.throwIfAborted();

    await setStatus('indexing');
    const canon = buildCanon(rec.id, parsed.blocks);
    if (!canon.text) {
      const why = parsed.warnings?.find((w) => w.startsWith('ocr:'))?.replace(/^ocr:\s*/, '');
      throw new IngestError(why ? `No text found (${why}).` : 'No text found in this file.');
    }
    const shard = encodeBm25Shard(buildBm25Shard(canon));
    emit(1, 3, 'canon');
    // Data first, record last: a crash before the final putDoc leaves a resumable status.
    await store.putCanon(canon);
    await store.putSegment(bm25SegmentName(rec.id), shard);
    await store.putSegment(
      `meta:${rec.id}`,
      JSON.stringify({ v: 1, pipelineVersion: PIPELINE_VERSION, pages: parsed.pages, pageSizes: parsed.pageSizes, pageInfo: parsed.pageInfo, warnings: parsed.warnings ?? [], ocr: parsed.ocr }),
    );
    emit(2, 3, 'index');
    signal?.throwIfAborted();

    rec.chars = canon.text.length;
    if (parsed.pages != null) rec.pages = parsed.pages;
    else delete rec.pages;
    if (parsed.ocr) rec.ocr = parsed.ocr;
    else delete rec.ocr;
    rec.title = docTitle(canon, parsed.title, rec.name);
    rec.summary = docSummary(canon, rec.title);
    await setStatus('ready');
    emit(1, 1, parsed.warnings?.length ? `${parsed.warnings.length} warning(s)` : undefined);
    for (const p of parsed.pageInfo ?? []) if (p.route === 'ocr') await store.deleteSegment(`ocrpage:${rec.id}:${p.n}`).catch(() => {});
  } catch (err) {
    await writes.catch(() => {});
    const aborted = signal?.aborted || (err as { name?: string })?.name === 'AbortError';
    rec.status = 'error';
    rec.error = aborted ? 'Cancelled' : err instanceof Error && err.message ? err.message : 'Ingestion failed.';
    rec.updatedAt = now();
    await store.putDoc({ ...rec });
    emit(0, 1, rec.error);
  }
  return rec;
}
