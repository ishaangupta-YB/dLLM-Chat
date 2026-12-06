// KbService over any KbStore: the read primitives the agent and UI use.
// Documents load lazily (canon + `bm25:<docId>` shard, rebuilt from the canon
// when missing or stale); the scope (collections) decides which documents are
// loaded, so BM25 statistics and results depend only on what is in scope.
// Embeddings fill in the background (pinned docs first, then docs being
// read); semantic search falls back to BM25 until they are ready, and hybrid
// fuses BM25 and vector top-50 with RRF (k=60). Every hit's text is the exact
// canonical slice of its span. Errors are written for the agent to read.
// Contract: lib/kb/contracts.ts (KbService). Runs in the KB worker (kb.worker.ts)
// or in-process (tests, Node benchmarks).
import { blockIndexAt, blocksInRange, locate as locateSpan } from '../canon';
import type { ChunkOptions } from '../chunk';
import type {
  DocSummary,
  GrepRequestOptions,
  KbDocRecord,
  KbHit,
  KbService,
  KbStats,
  KbStore,
  OutlineNode,
  SearchOptions,
  SpanText,
} from '../contracts';
import { KB_LIMITS } from '../contracts';
import type { Embedder } from '../embed/types';
import { Bm25Index, type Bm25Hit } from '../index/bm25';
import { reciprocalRankFusion } from '../index/fusion';
import { grep as grepDocs } from '../index/grep';
import { buildOutline, headingTitle, sectionEnd } from '../index/outline';
import { bm25SegmentName, buildBm25Shard, decodeBm25Shard, encodeBm25Shard, isShardFresh } from '../index/shard';
import { foldText } from '../index/tokenize';
import { VectorIndex, readVectorShardHeader, vectorSegmentName, type VectorHit } from '../index/vectors';
import type { CanonDoc, DocId, Locator, Span } from '../types';

export interface EmbedProgress {
  state: 'off' | 'loading' | 'embedding' | 'idle' | 'error';
  modelId?: string;
  /** Documents waiting for (or partway through) embedding. */
  queuedDocs: number;
  embeddedDocs: number;
  doneChunks: number;
  totalChunks: number;
  currentDocId?: DocId;
  error?: string;
}

export interface KbServiceOptions {
  /**
   * Embedding model. A factory is called lazily, the first time a document
   * loads; resolving to undefined means BM25 only. Omit for BM25 only.
   */
  embedder?: Embedder | Promise<Embedder | undefined> | (() => Promise<Embedder | undefined>);
  /** Embed loaded documents in the background. Default true. */
  autoEmbed?: boolean;
  /** Default cap for read() and neighbors() text. Default 12,000 chars. */
  maxReadChars?: number;
  /** Time budget per grep call. Default 250 ms. */
  grepTimeBudgetMs?: number;
  /** semantic()/hybrid() fall back to BM25 if the query embedding takes longer. Default 3,000 ms. */
  queryEmbedTimeoutMs?: number;
  /** Chunks per embedding call. Default 16. */
  embedBatchSize?: number;
  /** Chunking used when a BM25 shard has to be rebuilt. */
  chunk?: ChunkOptions;
  /** Write rebuilt BM25 shards and new vector shards back to the store. Default true. */
  persist?: boolean;
  onEmbedProgress?: (p: EmbedProgress) => void;
}

/** KbService plus worker-side controls (embedding priority and progress). */
export interface LocalKbService extends KbService {
  /** Embed these documents before others. */
  pin(docIds: DocId[]): Promise<void>;
  embedProgress(): Promise<EmbedProgress>;
  /** Over Comlink pass Comlink.proxy(cb). null removes it. */
  setEmbedProgressListener(cb: ((p: EmbedProgress) => void) | null): void;
  /** Resolves when the embedder has resolved and the embedding queue is empty. */
  whenEmbedded(): Promise<void>;
  dispose(): void;
}

/** Statuses whose canon and BM25 shard are complete. */
const SEARCHABLE = new Set<KbDocRecord['status']>(['ready', 'embedding']);
export const DEFAULT_READ_CHARS = 12_000;
export const MAX_READ_CHARS = 50_000;
const MAX_K = 100;
const FUSION_DEPTH = 50;
const EMBED_TEXT_CHARS = 4_000;
const MAX_QUERY_CHARS = 2_000;

interface ChunkRow {
  id: string;
  start: number;
  end: number;
}

interface LoadedDoc {
  rec: KbDocRecord;
  version: string;
  canon: CanonDoc;
  chunks: ChunkRow[];
  embedded: boolean;
  outline?: OutlineNode[];
}

interface EmbedJob {
  docId: DocId;
  version: string;
  seq: number;
  rows: ChunkRow[];
  texts: string[];
  vectors: Float32Array[];
}

const versionOf = (r: KbDocRecord) => `${r.sha256}|${r.pipelineVersion}|${r.chars}`;
const isEmbedder = (x: unknown): x is Embedder => !!x && typeof (x as Embedder).embed === 'function' && typeof (x as Embedder).dim === 'number';
const yieldTick = () => new Promise<void>((r) => setTimeout(r, 0));

function kbError(fn: string, msg: string): Error {
  return new Error(`kb.${fn}: ${msg}`);
}

function clampInt(fn: string, name: string, v: unknown, def: number, min: number, max: number): number {
  if (v == null) return def;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw kbError(fn, `${name} must be a number`);
  return Math.max(min, Math.min(max, Math.floor(v)));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.catch(() => undefined),
    new Promise<undefined>((r) => {
      timer = setTimeout(() => r(undefined), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function createKbService(store: KbStore, opts: KbServiceOptions = {}): LocalKbService {
  const maxReadDefault = Math.min(MAX_READ_CHARS, Math.max(1, opts.maxReadChars ?? DEFAULT_READ_CHARS));
  const batchSize = Math.max(1, opts.embedBatchSize ?? 16);
  const persist = opts.persist !== false;
  const autoEmbed = opts.autoEmbed !== false;

  let scope: string[] = [];
  const docs = new Map<DocId, LoadedDoc>();
  /** In scope but not searchable yet (status), for clearer errors. */
  let pendingInScope = new Map<DocId, KbDocRecord['status']>();
  const bm25 = new Bm25Index();

  // ---- serialisation of state changes ----
  let chain: Promise<unknown> = Promise.resolve();
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const p = chain.then(fn);
    chain = p.catch(() => undefined);
    return p;
  }

  // ---- embedder state ----
  let embedder: Embedder | undefined;
  let vectors: VectorIndex | undefined;
  let embedState: 'none' | 'pending' | 'ready' | 'off' | 'failed' = opts.embedder ? 'none' : 'off';
  let embedError: string | undefined;
  let embedderSettled: Promise<void> | undefined;
  let warm = false;
  let warming: Promise<void> | undefined;
  const jobs = new Map<DocId, EmbedJob>();
  let jobSeq = 0;
  let pumping = false;
  let hold = 0;
  let currentJob: DocId | undefined;
  const pinned = new Map<DocId, number>();
  const touched = new Map<DocId, number>();
  let touchSeq = 0;
  let drainWaiters: (() => void)[] = [];
  let progressListener = opts.onEmbedProgress ?? null;
  let disposed = false;

  function ensureEmbedder(): void {
    if (embedState !== 'none' || !autoEmbed) return;
    embedState = 'pending';
    const src = opts.embedder;
    const resolved = isEmbedder(src) ? Promise.resolve(src) : Promise.resolve(typeof src === 'function' ? src() : src);
    embedderSettled = resolved.then(
      async (e) => {
        if (!e || disposed) {
          embedState = 'off';
          return;
        }
        embedder = e;
        vectors = new VectorIndex({ modelId: e.modelId, dim: e.dim, dtype: e.dtype ?? 'fp32' });
        embedState = 'ready';
        await exclusive(() =>
          holdPump(async () => {
            for (const doc of [...docs.values()]) await attachVectors(doc);
          }),
        );
        if (!jobs.size) void warmUp();
        emitProgress();
      },
      (err) => {
        embedState = 'failed';
        embedError = (err as Error)?.message ?? String(err);
        emitProgress();
      },
    );
  }

  function warmUp(): Promise<void> {
    if (warm || !embedder) return Promise.resolve();
    warming ??= embedder.embed(['warm up'], 'query').then(
      () => {
        warm = true;
      },
      () => {
        warming = undefined;
      },
    );
    return warming;
  }

  // ---- loading ----
  async function attachVectors(doc: LoadedDoc): Promise<void> {
    if (!vectors || embedState !== 'ready') return;
    const id = doc.rec.id;
    const raw = await store.getSegment(vectorSegmentName(id)).catch(() => undefined);
    const buf = raw instanceof ArrayBuffer ? raw : ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice().buffer : undefined;
    if (buf) {
      try {
        const h = readVectorShardHeader(buf);
        const same =
          h.docId === id &&
          h.n === doc.chunks.length &&
          doc.chunks.every((c, i) => c.id === h.ids[i] && c.start === h.starts[i] && c.end === h.ends[i]);
        if (same) {
          vectors.addShard(buf); // throws VectorModelMismatchError for another model
          doc.embedded = true;
          return;
        }
      } catch {
        // Other model or stale rows: re-embed below.
      }
    }
    enqueueEmbed(doc);
  }

  async function loadDoc(rec: KbDocRecord): Promise<void> {
    const canon = await store.getCanon(rec.id);
    if (!canon || canon.docId !== rec.id) {
      pendingInScope.set(rec.id, rec.status);
      return;
    }
    let shard = decodeBm25Shard(await store.getSegment(bm25SegmentName(rec.id)).catch(() => undefined), rec.id);
    if (!shard || !isShardFresh(shard, canon)) {
      shard = buildBm25Shard(canon, opts.chunk);
      if (persist) await store.putSegment(bm25SegmentName(rec.id), encodeBm25Shard(shard)).catch(() => undefined);
    }
    bm25.addShard(shard);
    const doc: LoadedDoc = { rec, version: versionOf(rec), canon, chunks: bm25.chunksOf(rec.id), embedded: false };
    docs.set(rec.id, doc);
    ensureEmbedder();
    await attachVectors(doc);
  }

  function unload(id: DocId): void {
    docs.delete(id);
    bm25.remove(id);
    vectors?.remove(id);
    jobs.delete(id);
  }

  async function doSync(): Promise<void> {
    const recs = await store.listDocs(scope.length === 1 ? scope[0] : undefined);
    const inScope = scope.length ? new Set(scope) : null;
    const visible = new Map<DocId, KbDocRecord>();
    const pending = new Map<DocId, KbDocRecord['status']>();
    for (const r of recs) {
      if (inScope && !inScope.has(r.collectionId)) continue;
      if (SEARCHABLE.has(r.status)) visible.set(r.id, r);
      else pending.set(r.id, r.status);
    }
    pendingInScope = pending;
    for (const [id, doc] of [...docs]) {
      const r = visible.get(id);
      if (!r || versionOf(r) !== doc.version) unload(id);
      else doc.rec = r;
    }
    const missing = [...visible.values()].filter((r) => !docs.has(r.id)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (let i = 0; i < missing.length; i += 4) await Promise.all(missing.slice(i, i + 4).map(loadDoc));
    if (missing.length) emitProgress();
  }

  const sync = () => exclusive(() => holdPump(doSync));

  /** Queue jobs without starting them, so priorities apply to the whole batch. */
  async function holdPump<T>(fn: () => Promise<T>): Promise<T> {
    hold++;
    try {
      return await fn();
    } finally {
      if (--hold === 0 && jobs.size) void pump();
    }
  }

  // ---- embedding queue ----
  function enqueueEmbed(doc: LoadedDoc): void {
    if (!embedder || jobs.has(doc.rec.id)) return;
    const { canon } = doc;
    const texts = doc.chunks.map((c) => {
      const b = canon.blocks[Math.max(0, blockIndexAt(canon, c.start))];
      const trail = b?.headingPath.length ? `${b.headingPath.join(' › ')}\n` : '';
      return (trail + canon.text.slice(c.start, c.end)).slice(0, EMBED_TEXT_CHARS);
    });
    jobs.set(doc.rec.id, { docId: doc.rec.id, version: doc.version, seq: jobSeq++, rows: doc.chunks, texts, vectors: [] });
    if (!hold) void pump();
  }

  function pickJob(): EmbedJob | undefined {
    let best: EmbedJob | undefined;
    let bestKey: [number, number] = [Infinity, Infinity];
    for (const job of jobs.values()) {
      const pin = pinned.get(job.docId);
      const touch = touched.get(job.docId);
      // Lower is better: pinned (by pin order), then most recently read, then FIFO.
      const key: [number, number] = pin != null ? [0, pin] : touch != null ? [1, -touch] : [2, job.seq];
      if (key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1])) {
        best = job;
        bestKey = key;
      }
    }
    return best;
  }

  async function pump(): Promise<void> {
    if (pumping || !embedder) return;
    pumping = true;
    try {
      while (jobs.size && embedder && !disposed) {
        const job = pickJob()!;
        const doc = docs.get(job.docId);
        if (!doc || doc.version !== job.version) {
          jobs.delete(job.docId);
          continue;
        }
        currentJob = job.docId;
        const from = job.vectors.length;
        const batch = job.texts.slice(from, from + batchSize);
        if (batch.length) {
          let out: Float32Array[];
          try {
            out = await embedder.embed(batch, 'document');
            if (out.length !== batch.length || out.some((v) => v.length !== embedder!.dim)) throw new Error('embedder returned vectors of the wrong shape');
          } catch (e) {
            embedState = 'failed';
            embedError = (e as Error)?.message ?? String(e);
            jobs.clear();
            break;
          }
          warm = true;
          if (jobs.get(job.docId) !== job) continue; // removed while embedding
          job.vectors.push(...out);
        }
        if (job.vectors.length >= job.texts.length) {
          jobs.delete(job.docId);
          const cur = docs.get(job.docId);
          if (cur && cur.version === job.version && vectors) {
            vectors.add(job.docId, job.rows, job.vectors);
            cur.embedded = true;
            if (persist) await saveVectors(job.docId);
          }
        }
        emitProgress();
        await yieldTick();
      }
    } finally {
      pumping = false;
      currentJob = undefined;
      emitProgress();
      if (!jobs.size || embedState !== 'ready') {
        const w = drainWaiters;
        drainWaiters = [];
        w.forEach((f) => f());
      }
    }
  }

  async function saveVectors(id: DocId): Promise<void> {
    const buf = vectors?.exportShard(id);
    if (!buf || !embedder) return;
    try {
      await store.putSegment(vectorSegmentName(id), buf);
      const rec = await store.getDoc(id);
      if (rec && (rec.embeddingModel !== embedder.modelId || rec.status === 'embedding')) {
        await store.putDoc({ ...rec, embeddingModel: embedder.modelId, status: rec.status === 'embedding' ? 'ready' : rec.status });
      }
    } catch {
      // Persisting is best-effort; vectors stay in memory for this session.
    }
  }

  function progress(): EmbedProgress {
    let total = 0;
    let done = 0;
    let embeddedDocs = 0;
    for (const d of docs.values()) {
      total += d.chunks.length;
      if (d.embedded) {
        done += d.chunks.length;
        embeddedDocs++;
      } else done += jobs.get(d.rec.id)?.vectors.length ?? 0;
    }
    const state: EmbedProgress['state'] =
      embedState === 'off' || (embedState === 'none' && !autoEmbed)
        ? 'off'
        : embedState === 'failed'
          ? 'error'
          : embedState === 'pending' || embedState === 'none'
            ? 'loading'
            : jobs.size
              ? 'embedding'
              : 'idle';
    return {
      state,
      modelId: embedder?.modelId,
      queuedDocs: jobs.size,
      embeddedDocs,
      doneChunks: done,
      totalChunks: total,
      currentDocId: currentJob,
      error: embedError,
    };
  }

  function emitProgress(): void {
    if (!progressListener) return;
    try {
      void progressListener(progress());
    } catch {
      // Listener errors must not break the queue.
    }
  }

  function touch(id: DocId): void {
    touched.set(id, ++touchSeq);
  }

  // ---- validation and conversion ----
  function scopeError(fn: string, id: unknown): Error {
    if (typeof id !== 'string' || !id) return kbError(fn, 'docId must be a non-empty string.');
    const status = pendingInScope.get(id);
    if (status) return kbError(fn, `document "${id}" is not searchable yet (status: ${status}). Try again after ingestion finishes.`);
    return kbError(fn, `unknown or out-of-scope document "${id}". Use kb.list() to see the documents in scope.`);
  }

  async function getDoc(fn: string, id: DocId): Promise<LoadedDoc> {
    await sync();
    const doc = typeof id === 'string' ? docs.get(id) : undefined;
    if (!doc) throw scopeError(fn, id);
    return doc;
  }

  async function resolveDocIds(fn: string, ids: DocId[] | undefined): Promise<DocId[]> {
    await sync();
    if (ids != null && !Array.isArray(ids)) throw kbError(fn, 'docs must be an array of document ids.');
    if (!ids?.length) return [...docs.keys()].sort();
    for (const id of ids) if (typeof id !== 'string' || !docs.has(id)) throw scopeError(fn, id);
    return [...new Set(ids)].sort();
  }

  async function validateSpan(fn: string, span: Span): Promise<LoadedDoc> {
    if (!span || typeof span !== 'object') throw kbError(fn, 'expected a span {docId, start, end}.');
    const doc = await getDoc(fn, span.docId);
    const len = doc.canon.text.length;
    const { start, end } = span;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > len) {
      throw new RangeError(`kb.${fn}: span [${start}, ${end}) is invalid for document "${span.docId}" (length ${len}); need 0 ≤ start < end ≤ ${len}.`);
    }
    return doc;
  }

  function checkQuery(fn: string, query: unknown): string {
    if (typeof query !== 'string' || !query.trim()) throw kbError(fn, 'query must be a non-empty string.');
    if (query.length > MAX_QUERY_CHARS) throw kbError(fn, `query is longer than ${MAX_QUERY_CHARS} characters.`);
    return query;
  }

  function toHit(h: { docId: DocId; start: number; end: number; score: number; chunkId?: string }, source: KbHit['source']): KbHit {
    const doc = docs.get(h.docId)!;
    const hit: KbHit = {
      docId: h.docId,
      start: h.start,
      end: h.end,
      score: h.score,
      source,
      docName: doc.rec.name,
      text: doc.canon.text.slice(h.start, h.end),
      locator: locateSpan(doc.canon, h),
    };
    if (h.chunkId) hit.chunkId = h.chunkId;
    return hit;
  }

  function spanText(doc: LoadedDoc, start: number, end: number, maxChars: number): SpanText {
    const text = doc.canon.text;
    let e = end;
    let truncated = false;
    if (e - start > maxChars) {
      e = start + maxChars;
      // Do not split a surrogate pair.
      const c = text.charCodeAt(e - 1);
      if (c >= 0xd800 && c <= 0xdbff && e - 1 > start) e--;
      truncated = true;
    }
    const span = { docId: doc.rec.id, start, end: e };
    return { ...span, text: text.slice(start, e), docName: doc.rec.name, locator: locateSpan(doc.canon, span), truncated };
  }

  function bm25Search(query: string, ids: DocId[], k: number): Bm25Hit[] {
    return bm25.search(query, { k, docIds: ids });
  }

  /** Vector hits, or undefined when semantic search cannot answer now (caller falls back to BM25). */
  async function vectorSearch(query: string, ids: DocId[], k: number, requireAll: boolean): Promise<VectorHit[] | undefined> {
    if (embedState !== 'ready' || !embedder || !vectors) return undefined;
    const embedded = ids.filter((id) => docs.get(id)!.embedded);
    for (const id of ids) if (!docs.get(id)!.embedded) touch(id);
    if (requireAll ? embedded.length < ids.length : !embedded.length) return undefined;
    if (!warm) {
      void warmUp();
      return undefined;
    }
    const q = await withTimeout(embedder.embed([query], 'query'), opts.queryEmbedTimeoutMs ?? 3_000);
    const v = q?.[0];
    if (!v || v.length !== vectors.model.dim) return undefined;
    // Docs may have been unloaded while the query was embedding.
    return vectors.search(v, { k, docIds: embedded.filter((id) => docs.has(id)) });
  }

  // ---- the API ----
  const service: LocalKbService = {
    async setScope(collectionIds) {
      if (!Array.isArray(collectionIds) || collectionIds.some((c) => typeof c !== 'string')) {
        throw kbError('setScope', 'collectionIds must be an array of strings.');
      }
      scope = [...new Set(collectionIds)].sort();
      await sync();
    },

    async list(o = {}) {
      await sync();
      // Agents read the whole scope through this (KB_LIMITS.listDocs); kb.list() in the sandbox has its own smaller cap.
      const limit = clampInt('list', 'limit', o.limit, 100, 1, KB_LIMITS.listDocs);
      const filter = o.filter != null ? foldText(String(o.filter)).trim() : '';
      const out: DocSummary[] = [];
      const sorted = [...docs.values()].sort((a, b) => {
        const x = a.rec.name.toLowerCase();
        const y = b.rec.name.toLowerCase();
        return x < y ? -1 : x > y ? 1 : a.rec.id < b.rec.id ? -1 : a.rec.id > b.rec.id ? 1 : 0;
      });
      for (const { rec } of sorted) {
        if (filter && ![rec.name, rec.title, rec.summary].some((s) => s && foldText(s).includes(filter))) continue;
        const s: DocSummary = { docId: rec.id, name: rec.name, mime: rec.mime, format: rec.format, chars: rec.chars };
        if (rec.title) s.title = rec.title;
        if (rec.pages != null) s.pages = rec.pages;
        if (rec.summary) s.summary = rec.summary;
        out.push(s);
        if (out.length >= limit) break;
      }
      return out;
    },

    async outline(docId) {
      const doc = await getDoc('outline', docId);
      touch(docId);
      doc.outline ??= buildOutline(doc.canon);
      return structuredClone(doc.outline);
    },

    async read(docId, range, o = {}) {
      const doc = await getDoc('read', docId);
      touch(docId);
      const maxChars = clampInt('read', 'maxChars', o?.maxChars, maxReadDefault, 1, MAX_READ_CHARS);
      const { canon } = doc;
      const len = canon.text.length;
      if (!range || typeof range !== 'object') throw kbError('read', 'range must be {start, end}, {page} or {section}.');
      if ('start' in range || 'end' in range) {
        const { start, end: rawEnd } = range as { start: number; end: number };
        // Like String.slice, an end past the document reads to its end ("read the
        // first 3,000 chars" of a short doc); a start outside it is an error.
        const end = Number.isInteger(rawEnd) && Number.isInteger(start) && start < len ? Math.min(rawEnd, len) : rawEnd;
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > len) {
          throw new RangeError(`kb.read: range [${start}, ${rawEnd}) is invalid for document "${docId}" (length ${len}); need integers 0 ≤ start < end, start < ${len}.`);
        }
        return spanText(doc, start, end, maxChars);
      }
      if ('page' in range) {
        const page = range.page;
        if (!Number.isInteger(page) || page < 1) throw kbError('read', 'page must be a positive integer (1-based).');
        const byPage = canon.blocks.some((b) => b.page != null);
        const key = byPage ? 'page' : canon.blocks.some((b) => b.slide != null) ? 'slide' : null;
        if (!key) throw kbError('read', `document "${docId}" has no page or slide information; read by {start, end} or {section} instead.`);
        const blocks = canon.blocks.filter((b) => b[key] === page);
        if (!blocks.length) {
          const max = canon.blocks.reduce((m, b) => Math.max(m, b[key] ?? 0), 0);
          throw new RangeError(`kb.read: ${key} ${page} has no text in document "${docId}" (${key}s 1–${max}).`);
        }
        return spanText(doc, blocks[0].start, blocks[blocks.length - 1].end, maxChars);
      }
      if ('section' in range) {
        const want = typeof range.section === 'string' ? foldText(range.section).trim() : '';
        if (!want) throw kbError('read', 'section must be a non-empty heading title.');
        const heads = canon.blocks.map((b, i) => ({ b, i, t: foldText(headingTitle(b.text)) })).filter((h) => h.b.kind === 'heading');
        const found = heads.find((h) => h.t === want) ?? heads.find((h) => h.t.startsWith(want)) ?? heads.find((h) => h.t.includes(want));
        if (!found) {
          const names = heads.slice(0, 20).map((h) => `"${headingTitle(h.b.text)}"`);
          throw kbError('read', `no section matching "${range.section}" in document "${docId}". ${names.length ? `Sections: ${names.join(', ')}${heads.length > 20 ? ', …' : ''}.` : 'The document has no headings; use kb.outline() or read by {page} / {start, end}.'}`);
        }
        return spanText(doc, found.b.start, sectionEnd(canon, found.i), maxChars);
      }
      throw kbError('read', 'range must be {start, end}, {page} or {section}.');
    },

    async grep(pattern, o: GrepRequestOptions = {}) {
      if (typeof pattern !== 'string') throw kbError('grep', 'pattern must be a string.');
      const ids = await resolveDocIds('grep', o.docs);
      const res = grepDocs(
        ids.map((id) => ({ docId: id, text: docs.get(id)!.canon.text })),
        pattern,
        {
          literal: o.literal,
          ignoreCase: o.ignoreCase,
          window: clampInt('grep', 'window', o.window, 80, 0, 400),
          limit: clampInt('grep', 'limit', o.limit, 50, 1, 500),
          timeBudgetMs: opts.grepTimeBudgetMs ?? 250,
        },
      );
      if ('error' in res) throw kbError('grep', res.error);
      return res.hits.map((h) => {
        const doc = docs.get(h.docId)!;
        const from = h.start - h.before.length;
        const to = h.end + h.after.length;
        return {
          docId: h.docId,
          start: h.start,
          end: h.end,
          score: h.score,
          source: 'grep' as const,
          docName: doc.rec.name,
          text: doc.canon.text.slice(from, to),
          locator: locateSpan(doc.canon, h),
        };
      });
    },

    async bm25(query, o: SearchOptions = {}) {
      checkQuery('bm25', query);
      const k = clampInt('bm25', 'k', o.k, 10, 1, MAX_K);
      const ids = await resolveDocIds('bm25', o.docs);
      return bm25Search(query, ids, k).map((h) => toHit(h, 'bm25'));
    },

    async semantic(query, o: SearchOptions = {}) {
      checkQuery('semantic', query);
      const k = clampInt('semantic', 'k', o.k, 10, 1, MAX_K);
      const ids = await resolveDocIds('semantic', o.docs);
      const vh = await vectorSearch(query, ids, k, true);
      if (!vh) return bm25Search(query, ids, k).map((h) => toHit(h, 'bm25'));
      return vh.map((h) => toHit(h, 'semantic'));
    },

    async hybrid(query, o: SearchOptions = {}) {
      checkQuery('hybrid', query);
      const k = clampInt('hybrid', 'k', o.k, 10, 1, MAX_K);
      const ids = await resolveDocIds('hybrid', o.docs);
      const lexical = bm25Search(query, ids, Math.max(k, FUSION_DEPTH));
      const vh = await vectorSearch(query, ids, Math.max(k, FUSION_DEPTH), false);
      if (!vh) return lexical.slice(0, k).map((h) => toHit(h, 'bm25'));
      const fused = reciprocalRankFusion<{ docId: DocId; start: number; end: number; score: number; chunkId?: string }>([lexical, vh], { limit: k });
      return fused.filter((h) => docs.has(h.docId)).map((h) => toHit(h, 'hybrid'));
    },

    async neighbors(span, o = {}) {
      const doc = await validateSpan('neighbors', span);
      touch(span.docId);
      const before = clampInt('neighbors', 'before', o?.before, 1, 0, 20);
      const after = clampInt('neighbors', 'after', o?.after, 1, 0, 20);
      const { blocks } = doc.canon;
      const inside = blocksInRange(doc.canon, span.start, span.end);
      const first = inside.length ? inside[0].index : Math.max(0, blockIndexAt(doc.canon, span.start));
      const last = inside.length ? inside[inside.length - 1].index : first;
      const out: SpanText[] = [];
      for (let i = Math.max(0, first - before); i < first; i++) out.push(spanText(doc, blocks[i].start, blocks[i].end, maxReadDefault));
      for (let i = last + 1; i <= Math.min(blocks.length - 1, last + after); i++) out.push(spanText(doc, blocks[i].start, blocks[i].end, maxReadDefault));
      return out;
    },

    async locate(span): Promise<Locator> {
      const doc = await validateSpan('locate', span);
      return locateSpan(doc.canon, span);
    },

    async slice(span) {
      const doc = await validateSpan('slice', span);
      return doc.canon.text.slice(span.start, span.end);
    },

    async canon(docId) {
      await sync();
      return docs.get(docId)?.canon;
    },

    async stats(): Promise<KbStats> {
      await sync();
      let chars = 0;
      let chunks = 0;
      let embedded = 0;
      let all = docs.size > 0;
      for (const d of docs.values()) {
        chars += d.canon.text.length;
        chunks += d.chunks.length;
        if (d.embedded) embedded += d.chunks.length;
        else all = false;
      }
      const s: KbStats = { docs: docs.size, chars, chunks, embedded, semanticReady: embedState === 'ready' && warm && all };
      if (embedder) s.embeddingModel = embedder.modelId;
      return s;
    },

    async refresh(docId) {
      if (typeof docId !== 'string' || !docId) throw kbError('refresh', 'docId must be a non-empty string.');
      await exclusive(() =>
        holdPump(async () => {
          unload(docId);
          await doSync();
        }),
      );
    },

    async remove(docId) {
      if (typeof docId !== 'string' || !docId) throw kbError('remove', 'docId must be a non-empty string.');
      await exclusive(async () => {
        unload(docId);
        pinned.delete(docId);
        touched.delete(docId);
        await store.deleteDoc(docId);
      });
      emitProgress();
    },

    async pin(docIds) {
      if (!Array.isArray(docIds)) throw kbError('pin', 'docIds must be an array.');
      for (const id of docIds) if (typeof id === 'string' && !pinned.has(id)) pinned.set(id, pinned.size);
    },

    async embedProgress() {
      return progress();
    },

    setEmbedProgressListener(cb) {
      progressListener = cb;
    },

    async whenEmbedded() {
      await sync();
      for (;;) {
        await chain;
        if (embedderSettled) await embedderSettled;
        await chain;
        if (!jobs.size || embedState !== 'ready') {
          if (!pumping) return;
        }
        await new Promise<void>((r) => drainWaiters.push(r));
      }
    },

    dispose() {
      disposed = true;
      progressListener = null;
      jobs.clear();
      (embedder as { terminate?: () => void } | undefined)?.terminate?.();
    },
  };
  return service;
}
