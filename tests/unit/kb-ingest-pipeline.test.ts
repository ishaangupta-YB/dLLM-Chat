import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PIPELINE_VERSION, type IngestFile, type IngestProgress, type KbStore, type Parser } from '@/lib/kb/contracts';
import { Bm25Index } from '@/lib/kb/index/bm25';
import { decodeBm25Shard } from '@/lib/kb/index/shard';
import { createIngestApi, KB_WRITER_LOCK } from '@/lib/kb/ingest/api';
import { setOcrEngineForTests, type OcrEngine } from '@/lib/kb/ingest/ocr';
import { ingestFile, reingestDoc, resumePending, sha256Hex } from '@/lib/kb/ingest/pipeline';
import { docSummary, docTitle } from '@/lib/kb/ingest/summary';
import { buildCanon } from '@/lib/kb/canon';
import { createBrowserStore, createMemoryStore } from '@/lib/kb/store';
import { makeDocx, makeReportPdf } from '../fixtures/kb/builders';

const enc = (s: string) => new TextEncoder().encode(s);
const file = (name: string, body: string | Uint8Array, mime = ''): IngestFile => {
  const bytes = typeof body === 'string' ? enc(body) : body;
  return { name, mime, bytes: bytes.slice().buffer as ArrayBuffer };
};

const MD = '# Field guide\n\nOwls hunt at night. They have silent flight feathers and excellent hearing.\n\n## Diet\n\nMice, voles and insects.';

afterEach(() => {
  setOcrEngineForTests(null);
  vi.unstubAllGlobals();
});

describe('ingestFile', () => {
  it('runs queued → parsing → indexing → ready and stores canon, the binary BM25 shard and meta', async () => {
    const store = createMemoryStore();
    const progress: IngestProgress[] = [];
    const rec = await ingestFile(store, file('guide.md', MD), 'c1', { onProgress: (p) => progress.push(p) });
    expect(rec).toMatchObject({ status: 'ready', format: 'markdown', mime: 'text/markdown', title: 'Field guide', pipelineVersion: PIPELINE_VERSION, collectionId: 'c1' });
    expect(rec.sha256).toBe(await sha256Hex(enc(MD)));
    expect(rec.summary).toBe('Owls hunt at night. They have silent flight feathers and excellent hearing.');
    expect(rec.error).toBeUndefined();
    const statuses = [...new Set(progress.map((p) => p.status))];
    expect(statuses).toEqual(['queued', 'parsing', 'indexing', 'ready']);
    expect(await store.getDoc(rec.id)).toEqual(rec);

    const canon = (await store.getCanon(rec.id))!;
    expect(canon.text.length).toBe(rec.chars);
    for (const b of canon.blocks) expect(canon.text.slice(b.start, b.end)).toBe(b.text);
    expect(canon.blocks.map((b) => b.line)).toEqual([1, 3, 5, 7]);

    const raw = await store.getSegment(`bm25:${rec.id}`);
    expect(raw).toBeInstanceOf(ArrayBuffer);
    const shard = decodeBm25Shard(raw, rec.id)!;
    expect(shard).toMatchObject({ kind: 'bm25-shard', docId: rec.id, canonLength: canon.text.length });
    const index = new Bm25Index();
    index.addShard(shard);
    const [hit] = index.search('voles');
    expect(canon.text.slice(hit.start, hit.end)).toContain('Mice, voles and insects.');
    expect(JSON.parse((await store.getSegment(`meta:${rec.id}`)) as string)).toMatchObject({ v: 1, pipelineVersion: PIPELINE_VERSION, warnings: [] });
    expect(new Uint8Array(await (await store.getOriginal(rec.id))!.arrayBuffer())).toEqual(enc(MD));
  });

  it('dedups by sha256 within a collection, not across collections, and coalesces concurrent duplicates', async () => {
    const store = createMemoryStore();
    let runs = 0;
    const parsers = { markdown: (async (b, n, m, o) => (runs++, (await import('@/lib/kb/ingest/markdown')).parseMarkdown(b, n, m, o))) as Parser };
    const [a, b] = await Promise.all([ingestFile(store, file('a.md', MD), 'c1', { parsers }), ingestFile(store, file('copy.md', MD), 'c1', { parsers })]);
    expect(a.id).toBe(b.id);
    const again = await ingestFile(store, file('again.md', MD), 'c1', { parsers });
    expect(again.id).toBe(a.id);
    expect(runs).toBe(1);
    const other = await ingestFile(store, file('a.md', MD), 'c2', { parsers });
    expect(other.id).not.toBe(a.id);
    expect(runs).toBe(2);
    const forced = await ingestFile(store, file('a.md', MD), 'c1', { parsers, force: true });
    expect(forced.id).toBe(a.id);
    expect(runs).toBe(3);
    expect(await store.listDocs()).toHaveLength(2);
  });

  it('returns an unsaved error record for rejected files', async () => {
    const store = createMemoryStore();
    const rec = await ingestFile(store, file('tool.bin', new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1])), 'c1');
    expect(rec.status).toBe('error');
    expect(rec.error).toMatch(/binary/);
    expect(await store.listDocs()).toEqual([]);
    const big = await ingestFile(store, file('big.txt', 'x'.repeat(100)), 'c1', { maxBytes: 10 });
    expect(big.error).toMatch(/too large/);
  });

  it('records parse failures and empty documents as errors, and retries them on re-add', async () => {
    const store = createMemoryStore();
    const boom: Parser = async () => {
      throw new Error('Parser exploded');
    };
    const failed = await ingestFile(store, file('x.md', MD), 'c1', { parsers: { markdown: boom } });
    expect(failed).toMatchObject({ status: 'error', error: 'Parser exploded' });
    expect((await store.getDoc(failed.id))?.status).toBe('error');
    const retried = await ingestFile(store, file('x.md', MD), 'c1');
    expect(retried).toMatchObject({ id: failed.id, status: 'ready' });
    expect(retried.error).toBeUndefined();
    const empty = await ingestFile(store, file('blank.txt', '   \n\n  '), 'c1');
    expect(empty).toMatchObject({ status: 'error', error: 'No text found in this file.' });
  });

  it('marks OCR pages with status ocr, records OCR stats and clears page checkpoints', async () => {
    const pdf = new Uint8Array(readFileSync(path.join(__dirname, '..', 'fixtures', 'kb', 'scanned.pdf')));
    const engine: OcrEngine = {
      name: 'fake',
      async *ocrPdfPages(_b, pages) {
        for (const page of pages) yield { page, width: 612, height: 792, chars: 9, confidence: 0.75, blocks: [{ kind: 'paragraph', text: `scan ${page}`, page }] };
      },
      ocrImage: async () => Promise.reject(new Error('unused')),
    };
    setOcrEngineForTests(engine);
    const store = createMemoryStore();
    const statuses: string[] = [];
    const rec = await ingestFile(store, file('scanned.pdf', pdf, 'application/pdf'), 'c1', { onProgress: (p) => statuses.push(p.status) });
    expect(rec).toMatchObject({ status: 'ready', format: 'pdf', pages: 4, ocr: { engine: 'ocria-nano-1', pages: 2, confidenceMean: 0.75 }, title: 'Scanned report' });
    expect(statuses).toContain('ocr');
    expect(await store.getSegment(`ocrpage:${rec.id}:1`)).toBeUndefined();
    const meta = JSON.parse((await store.getSegment(`meta:${rec.id}`)) as string);
    expect(meta.pageInfo.map((p: { route: string }) => p.route)).toEqual(['ocr', 'text', 'skip', 'ocr']);
    expect(meta.pageSizes).toHaveLength(4);
  });
});

/** A store whose writes start failing (the tab "dies") once `when` returns true. */
function crashingStore(inner: KbStore, when: (method: string, arg: unknown) => boolean): KbStore {
  let dead = false;
  return new Proxy(inner, {
    get(target, prop: string) {
      const fn = (target as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[prop];
      if (typeof fn !== 'function' || !prop.startsWith('put')) return fn?.bind(target);
      return async (...args: unknown[]) => {
        if (dead || when(prop, args[0])) {
          dead = true;
          throw new Error('tab closed');
        }
        return fn.apply(target, args);
      };
    },
  });
}

describe('resume', () => {
  it('re-runs a document left mid-ingest by a crash, without duplicating blocks', async () => {
    const store = createMemoryStore();
    const pdf = makeReportPdf(3);
    // Crash right when the pipeline tries to mark the doc ready.
    const crashing = crashingStore(store, (m, a) => m === 'putDoc' && (a as { status: string }).status === 'ready');
    await expect(ingestFile(crashing, file('r.pdf', pdf), 'c1')).rejects.toThrow('tab closed');
    const [stuck] = await store.listDocs();
    expect(stuck.status).toBe('indexing');
    // Simulate a stale partial checkpoint too.
    await store.putSegment(`ocrpage:${stuck.id}:9`, JSON.stringify({ pipelineVersion: 0, result: {} }));

    const progress: IngestProgress[] = [];
    const resumed = await resumePending(store, { onProgress: (p) => progress.push(p) });
    expect(resumed.map((d) => [d.id, d.status])).toEqual([[stuck.id, 'ready']]);
    expect(progress.at(-1)?.status).toBe('ready');
    const canon = (await store.getCanon(stuck.id))!;
    const clean = createMemoryStore();
    const fresh = await ingestFile(clean, file('r.pdf', pdf), 'c1');
    expect(canon.text).toBe((await clean.getCanon(fresh.id))!.text); // no duplicated pages or blocks
    expect(await store.getSegment(`ocrpage:${stuck.id}:9`)).toBeDefined(); // unrelated stale checkpoint is ignored
    expect(canon.text).toContain('Section 3: Operations review');
    expect(await resumePending(store)).toEqual([]);
  });

  it('resumes a doc that crashed during parsing and one whose original is missing', async () => {
    const store = createMemoryStore();
    const crashing = crashingStore(store, (m, a) => m === 'putDoc' && (a as { status: string }).status === 'indexing');
    await expect(ingestFile(crashing, file('g.md', MD), 'c1')).rejects.toThrow();
    await store.putDoc({ id: 'ghost', collectionId: 'c1', name: 'gone.md', mime: 'text/markdown', format: 'markdown', bytes: 1, sha256: 'x', createdAt: 0, updatedAt: 0, status: 'queued', chars: 0, pipelineVersion: 1 });
    const out = await resumePending(store);
    expect(out.map((d) => [d.name, d.status])).toEqual([
      ['gone.md', 'error'],
      ['g.md', 'ready'],
    ]);
    expect(out[0].error).toMatch(/original file is missing/);
  });

  it('reingestDoc refreshes a stored document from its original', async () => {
    const store = createMemoryStore();
    const rec = await ingestFile(store, file('g.md', MD), 'c1');
    await store.putDoc({ ...rec, pipelineVersion: 0 });
    const again = await reingestDoc(store, rec.id);
    expect(again).toMatchObject({ status: 'ready', pipelineVersion: PIPELINE_VERSION });
  });
});

describe('ingest API (worker surface)', () => {
  it('ingests files in order, holds the kb-writer lock and cancels a running document', async () => {
    const lockNames: string[] = [];
    vi.stubGlobal('navigator', { locks: { request: async (name: string, cb: () => Promise<unknown>) => (lockNames.push(name), cb()) } });
    const store = createMemoryStore();
    // Never finishes on its own: only an abort ends it.
    const slow: Parser = (_bytes, _name, _mime, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal?.throwIfAborted();
        opts.signal?.addEventListener('abort', () => reject(opts.signal!.reason));
      });
    const api = createIngestApi(store, { parsers: { text: slow } });
    let docId = '';
    const done = api.ingest([file('a.txt', 'alpha'), file('b.md', MD)], 'c1', (p) => {
      if (p.name === 'a.txt' && p.status === 'parsing' && !docId) {
        docId = p.docId;
        void api.cancel(docId);
      }
    });
    const recs = await done;
    expect(recs.map((r) => [r.name, r.status, r.error ?? null])).toEqual([
      ['a.txt', 'error', 'Cancelled'],
      ['b.md', 'ready', null],
    ]);
    expect(lockNames).toEqual([KB_WRITER_LOCK, KB_WRITER_LOCK]);
  });

  it('resume() re-runs pending docs; cancel() of a pending doc keeps it from resuming', async () => {
    const store = createMemoryStore();
    const crash = () => crashingStore(store, (m, a) => m === 'putDoc' && (a as { status: string }).status === 'parsing');
    await expect(ingestFile(crash(), file('one.md', MD), 'c1')).rejects.toThrow();
    await expect(ingestFile(crash(), file('two.md', `${MD}\n\nmore`), 'c1')).rejects.toThrow();
    const [one, two] = await store.listDocs();
    const api = createIngestApi(store);
    await api.cancel(two.id);
    const out = await api.resume();
    expect(out.map((d) => [d.id, d.status])).toEqual([[one.id, 'ready']]);
    expect((await store.getDoc(two.id))?.error).toBe('Cancelled');
  });

  it('works end to end on the IndexedDB store', async () => {
    const store = createBrowserStore({ dbName: `kb-ingest-${process.pid}` });
    const api = createIngestApi(store);
    const docx = await makeDocx([{ style: 'Heading1', text: 'Leave policy' }, { text: 'Staff get 25 days of paid leave per year.' }]);
    const [rec] = await api.ingest([file('leave.docx', docx)], 'hr');
    expect(rec).toMatchObject({ status: 'ready', format: 'docx', title: 'Leave policy', summary: 'Staff get 25 days of paid leave per year.' });
    expect((await store.getCanon(rec.id))?.text).toBe('# Leave policy\n\nStaff get 25 days of paid leave per year.');
    expect(await store.blobKind()).toBe('idb');
  });
});

describe('title and summary', () => {
  it('prefers the parser title, then the first heading, then the file name; summaries stay ≤200 chars', () => {
    const canon = buildCanon('d', [
      { kind: 'heading', level: 1, text: '# Intro' },
      { kind: 'paragraph', text: 'Short.' },
      { kind: 'paragraph', text: `${'Long sentence about the topic that goes on. '.repeat(10)}` },
    ]);
    expect(docTitle(canon, '  Parsed  Title ', 'f.pdf')).toBe('Parsed Title');
    expect(docTitle(canon, undefined, 'f.pdf')).toBe('Intro');
    expect(docTitle(buildCanon('e', [{ kind: 'paragraph', text: 'x' }]), undefined, 'dir/notes.final.txt')).toBe('notes.final');
    const s = docSummary(canon, 'Parsed Title');
    expect(s.startsWith('Intro: Long sentence about the topic that goes on.')).toBe(true);
    expect(s.length).toBeLessThanOrEqual(200);
    expect(docSummary(canon, 'Intro').startsWith('Long sentence')).toBe(true);
  });
});

describe('throughput', () => {
  it('ingests a 100-page born-digital PDF (pages/s logged)', async () => {
    const pdf = makeReportPdf(100, { paragraphsPerPage: 12 });
    const store = createMemoryStore();
    const t0 = performance.now();
    const rec = await ingestFile(store, file('big.pdf', pdf), 'bench');
    const ms = performance.now() - t0;
    expect(rec).toMatchObject({ status: 'ready', pages: 100 });
    const pps = 100 / (ms / 1000);
    console.log(`[kb-ingest] 100-page born-digital PDF (${(pdf.length / 1024).toFixed(0)} KB, ${rec.chars} chars): ${ms.toFixed(0)} ms, ${pps.toFixed(1)} pages/s`);
    expect(pps).toBeGreaterThan(5);
  }, 60_000);
});
