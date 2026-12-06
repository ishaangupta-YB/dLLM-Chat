import { describe, expect, it } from 'vitest';
import type { KbHit } from '@/lib/kb/contracts';
import { createHashEmbedder } from '@/lib/kb/embed/hash-embedder';
import type { Embedder } from '@/lib/kb/embed/types';
import { decodeBm25Shard } from '@/lib/kb/index/shard';
import { readVectorShardHeader } from '@/lib/kb/index/vectors';
import { createKbService } from '@/lib/kb/service/kb-service';
import type { CanonDoc } from '@/lib/kb/types';
import { FIXTURES, addDoc, createTestStore, seedFixtures } from './kb-service-helpers';

async function setup(opts: Parameters<typeof createKbService>[1] = {}) {
  const store = createTestStore();
  const canons = await seedFixtures(store);
  const kb = createKbService(store, opts);
  return { store, canons, kb };
}

function expectExactHits(hits: KbHit[], canons: Map<string, CanonDoc>) {
  for (const h of hits) {
    expect(h.text).toBe(canons.get(h.docId)!.text.slice(h.start, h.end));
    expect(h.docName).toBeTruthy();
    expect(h.locator).toBeTypeOf('object');
  }
}

describe('KbService: listing, scope and loading', () => {
  it('lists docs sorted by name, filters by name/title/summary and limits', async () => {
    const { kb } = await setup();
    const all = await kb.list();
    expect(all.map((d) => d.docId)).toEqual(['report', 'long', 'notes', 'deck']);
    expect((await kb.list({ filter: 'risks and outlook' })).map((d) => d.docId)).toEqual(['report']);
    expect((await kb.list({ filter: 'ROADMAP' })).map((d) => d.docId)).toEqual(['deck']);
    expect(await kb.list({ limit: 1 })).toHaveLength(1);
    expect(all[0]).toMatchObject({ name: 'Annual Report 2025.pdf', title: 'Annual Report', format: 'pdf', pages: 4 });
  });

  it('enforces scope with readable errors', async () => {
    const { kb } = await setup();
    await kb.setScope(['c2']);
    expect((await kb.list()).map((d) => d.docId)).toEqual(['notes']);
    await expect(kb.read('report', { start: 0, end: 5 })).rejects.toThrow(/out-of-scope document "report".*kb\.list/);
    await expect(kb.bm25('revenue', { docs: ['report'] })).rejects.toThrow(/out-of-scope/);
    await expect(kb.grep('Revenue', { docs: ['nope'] })).rejects.toThrow(/unknown or out-of-scope document "nope"/);
    expect(await kb.canon('report')).toBeUndefined();
    expect(await kb.bm25('revenue')).toEqual([]);
    expect((await kb.bm25('invoice')).every((h) => h.docId === 'notes')).toBe(true);
    await kb.setScope([]);
    expect(await kb.list()).toHaveLength(4);
    await expect(kb.setScope('c1' as unknown as string[])).rejects.toThrow(/array of strings/);
  });

  it('hides documents that are still ingesting and says so', async () => {
    const store = createTestStore();
    await addDoc(store, { id: 'wip', name: 'wip.pdf', status: 'parsing', blocks: [{ kind: 'paragraph', text: 'secret draft' }] });
    const kb = createKbService(store);
    expect(await kb.list()).toEqual([]);
    await expect(kb.read('wip', { start: 0, end: 3 })).rejects.toThrow(/not searchable yet \(status: parsing\)/);
    await store.putDoc({ ...(await store.getDoc('wip'))!, status: 'ready' });
    expect((await kb.bm25('draft'))[0]?.docId).toBe('wip');
  });

  it('builds and persists a BM25 shard when the segment is missing, reuses a fresh one and rebuilds a stale one', async () => {
    const { store, kb, canons } = await setup();
    await kb.list();
    const seg = decodeBm25Shard(store.segments.get('bm25:report') as string, 'report');
    expect(seg?.canonLength).toBe(canons.get('report')!.text.length);

    // A fresh service reuses it as-is.
    const kb2 = createKbService(store);
    const before = await kb.bm25('supply chain');
    expect(await kb2.bm25('supply chain')).toEqual(before);

    // A stale shard (wrong canon length) is rebuilt on load.
    store.segments.set('bm25:report', JSON.stringify({ ...seg, canonLength: 3, starts: [0], ends: [99999], chunkIds: ['x'], lengths: [1], postings: [] }));
    const kb3 = createKbService(store);
    expect(await kb3.bm25('supply chain')).toEqual(before);
    expect(decodeBm25Shard(store.segments.get('bm25:report') as string, 'report')?.canonLength).toBe(canons.get('report')!.text.length);
  });

  it('accepts a whole-index snapshot segment (one doc) from ingestion', async () => {
    const { Bm25Index } = await import('@/lib/kb/index/bm25');
    const { chunkDoc } = await import('@/lib/kb/chunk');
    const store = createTestStore();
    const canon = await addDoc(store, FIXTURES[0]);
    const idx = new Bm25Index();
    idx.add('report', chunkDoc(canon).map((c) => ({ ...c, text: canon.text.slice(c.start, c.end) })));
    store.segments.set('bm25:report', JSON.stringify(idx.toJSON()));
    const kb = createKbService(store);
    expect((await kb.bm25('margins'))[0].docId).toBe('report');
    expect(store.calls.putSegment ?? 0).toBe(0);
  });

  it('refresh() reloads a re-ingested doc', async () => {
    const { store, kb } = await setup();
    expect(await kb.bm25('zeppelin')).toEqual([]);
    const rec = (await store.getDoc('notes'))!;
    await addDoc(store, { id: 'notes', name: rec.name, collectionId: 'c2', blocks: [{ kind: 'paragraph', text: 'A zeppelin appeared over the office.' }] });
    await store.putDoc({ ...(await store.getDoc('notes'))!, sha256: 'changed' });
    await kb.refresh('notes');
    expect((await kb.bm25('zeppelin'))[0]).toMatchObject({ docId: 'notes', text: 'A zeppelin appeared over the office.' });
  });
});

describe('KbService: reading', () => {
  it('reads ranges, pages, slides and sections with exact text and locators', async () => {
    const { kb, canons } = await setup();
    const report = canons.get('report')!;
    const at = report.text.indexOf('Supply');
    const r = await kb.read('report', { start: at, end: at + 12 });
    expect(r).toMatchObject({ docId: 'report', text: 'Supply chain', docName: 'Annual Report 2025.pdf', truncated: false });
    expect(r.locator).toMatchObject({ page: 2, headingPath: ['Annual Report', 'Risks'] });

    const p2 = await kb.read('report', { page: 2 });
    expect(p2.text.startsWith('## Risks')).toBe(true);
    expect(p2.text.endsWith('margins in Europe.')).toBe(true);
    expect(p2.text).toBe(report.text.slice(p2.start, p2.end));

    const sec = await kb.read('report', { section: 'risks' });
    expect(sec.text).toContain('Exchange rate swings');
    expect(sec.text).not.toContain('Outlook');
    // An end past the document reads to its end (like String.slice); a start past it is an error.
    const tail = await kb.read('report', { start: report.text.length - 10, end: report.text.length + 5000 });
    expect(tail).toMatchObject({ end: report.text.length, text: report.text.slice(-10) });
    await expect(kb.read('report', { start: report.text.length, end: report.text.length + 5 })).rejects.toThrow(/is invalid for document/);
    const sub = await kb.read('report', { section: 'Curr' });
    expect(sub.text).toBe('### Currency\n\nExchange rate swings reduced margins in Europe.');

    const slide = await kb.read('deck', { page: 2 });
    expect(slide.text).toBe('Pricing\n\n- Team plan at $12 per seat\n- Enterprise plan with SSO');
    expect(slide.locator.slide).toBe(2);
  });

  it('caps reads and flags truncation', async () => {
    const { kb, canons } = await setup({ maxReadChars: 500 });
    const long = canons.get('long')!;
    const all = await kb.read('long', { start: 0, end: long.text.length });
    expect(all.truncated).toBe(true);
    expect(all.end - all.start).toBe(500);
    expect(all.text).toBe(long.text.slice(0, 500));
    const custom = await kb.read('long', { start: 10, end: 5000 }, { maxChars: 40 });
    expect(custom).toMatchObject({ start: 10, end: 50, truncated: true });

    const { kb: kbDefault } = await setup();
    const big = await kbDefault.read('long', { start: 0, end: long.text.length });
    expect(long.text.length).toBeGreaterThan(5_000);
    expect(big.truncated).toBe(long.text.length > 12_000);
  });

  it('validates read ranges', async () => {
    const { kb, canons } = await setup();
    const len = canons.get('report')!.text.length;
    await expect(kb.read('report', { start: 5, end: 5 })).rejects.toThrow(RangeError);
    await expect(kb.read('report', { start: -1, end: 5 })).rejects.toThrow(/need integers 0 ≤ start < end/);
    expect((await kb.read('report', { start: 0, end: len + 1 })).end).toBe(len);
    await expect(kb.read('report', { start: len, end: len + 1 })).rejects.toThrow(new RegExp(`length ${len}`));
    await expect(kb.read('report', { page: 9 })).rejects.toThrow(/page 9 has no text.*pages 1–4/);
    await expect(kb.read('report', { page: 0 })).rejects.toThrow(/positive integer/);
    await expect(kb.read('long', { page: 1 })).rejects.toThrow(/no page or slide information/);
    await expect(kb.read('report', { section: 'Appendix' })).rejects.toThrow(/Sections: "Annual Report", "Risks"/);
    await expect(kb.read('report', {} as never)).rejects.toThrow(/range must be/);
  });

  it('builds an outline tree with spans, pages and slides', async () => {
    const { kb, canons } = await setup();
    const report = canons.get('report')!;
    const tree = await kb.outline('report');
    expect(tree).toHaveLength(1);
    const root = tree[0];
    expect(root).toMatchObject({ title: 'Annual Report', level: 1, start: 0, end: report.text.length, page: 1 });
    expect(root.children.map((c) => c.title)).toEqual(['Risks', 'Outlook']);
    expect(root.children[0].children.map((c) => [c.title, c.page])).toEqual([['Currency', 2]]);
    const risks = root.children[0];
    expect(report.text.slice(risks.start, risks.end)).toBe((await kb.read('report', { section: 'Risks' })).text);

    const deck = await kb.outline('deck');
    expect(deck.map((n) => [n.title, n.slide])).toEqual([
      ['Slide 1: Roadmap 2026', 1],
      ['Slide 2: Pricing', 2],
      ['Slide 3: Risks: supply chain for hardware dongles.', 3],
    ]);
    expect(await kb.outline('long')).toEqual([]);
  });

  it('returns neighbouring blocks', async () => {
    const { kb, canons } = await setup();
    const report = canons.get('report')!;
    const b = report.blocks[3];
    const n = await kb.neighbors({ docId: 'report', start: b.start, end: b.end }, { before: 1, after: 2 });
    expect(n.map((s) => s.text)).toEqual([report.blocks[2].text, report.blocks[4].text, report.blocks[5].text]);
    const edge = await kb.neighbors({ docId: 'report', start: 0, end: 3 }, { before: 3, after: 0 });
    expect(edge).toEqual([]);
    await expect(kb.neighbors({ docId: 'report', start: 0, end: 0 })).rejects.toThrow(RangeError);
  });

  it('locates and slices spans, rejecting invalid ones', async () => {
    const { kb, canons } = await setup();
    const t = canons.get('notes')!.text;
    const at = t.indexOf('INV-2042');
    const span = { docId: 'notes', start: at, end: at + 8 };
    expect(await kb.slice(span)).toBe('INV-2042');
    expect(await kb.locate(span)).toMatchObject({ line: 3, headingPath: ['Weekly sync'] });
    await expect(kb.slice({ docId: 'notes', start: 0, end: t.length + 1 })).rejects.toThrow(RangeError);
    await expect(kb.slice({ docId: 'ghost', start: 0, end: 1 })).rejects.toThrow(/unknown or out-of-scope/);
    expect((await kb.canon('notes'))?.text).toBe(t);
  });
});

describe('KbService: search', () => {
  it('bm25 hits carry exact canon slices, names and locators, deterministically', async () => {
    const { kb, canons } = await setup();
    const hits = await kb.bm25('supply chain delays', { k: 5 });
    expect(hits[0]).toMatchObject({ docId: 'report', source: 'bm25' });
    expect(hits[0].locator.page).toBe(2);
    expect(hits.some((h) => h.docId === 'deck')).toBe(true);
    expectExactHits(hits, canons);
    expect(await kb.bm25('supply chain delays', { k: 5 })).toEqual(hits);
    expect((await kb.bm25('policy', { docs: ['long'], k: 3 })).every((h) => h.docId === 'long')).toBe(true);
    await expect(kb.bm25('  ')).rejects.toThrow(/non-empty/);
  });

  it('grep returns exact match spans with context slices and respects scope', async () => {
    const { kb, canons } = await setup();
    const hits = await kb.grep('INV-\\d+', { window: 10 });
    expect(hits.map((h) => canons.get(h.docId)!.text.slice(h.start, h.end))).toEqual(['INV-2041', 'INV-2042', 'INV-2042']);
    for (const h of hits) {
      const t = canons.get(h.docId)!.text;
      expect(h.text).toContain(t.slice(h.start, h.end));
      const from = t.indexOf(h.text);
      expect(from).toBeGreaterThanOrEqual(0);
      expect(h).toMatchObject({ source: 'grep', docName: 'meeting-notes.md' });
    }
    await expect(kb.grep('(a+)+')).rejects.toThrow(/kb\.grep: Nested quantifiers/);
    expect(await kb.grep('inv-2041', { ignoreCase: false })).toEqual([]);
    expect(await kb.grep('$12', { literal: true })).toHaveLength(1);
  });

  it('semantic and hybrid fall back to BM25 without an embedder', async () => {
    const { kb } = await setup();
    const lexical = await kb.bm25('pricing plan', { k: 5 });
    expect(await kb.semantic('pricing plan', { k: 5 })).toEqual(lexical);
    expect(await kb.hybrid('pricing plan', { k: 5 })).toEqual(lexical);
    const s = await kb.stats();
    expect(s).toMatchObject({ docs: 4, embedded: 0, semanticReady: false });
    expect(s.embeddingModel).toBeUndefined();
  });

  it('semantic falls back while embeddings are building, then uses vectors; hybrid fuses with RRF', async () => {
    const embedder = createHashEmbedder({ dim: 128, delayMs: 5 });
    const { kb, canons, store } = await setup({ embedder });
    // Before anything has been embedded: BM25 answers immediately.
    const early = await kb.semantic('pricing plan');
    expect(early.every((h) => h.source === 'bm25')).toBe(true);
    await kb.whenEmbedded();
    const s = await kb.stats();
    expect(s).toMatchObject({ docs: 4, semanticReady: true, embeddingModel: embedder.modelId });
    expect(s.embedded).toBe(s.chunks);

    const sem = await kb.semantic('enterprise plan with sso', { k: 3 });
    expect(sem[0]).toMatchObject({ docId: 'deck', source: 'semantic' });
    expectExactHits(sem, canons);

    const hyb = await kb.hybrid('supply chain', { k: 5 });
    expect(hyb.every((h) => h.source === 'hybrid')).toBe(true);
    expectExactHits(hyb, canons);
    expect(hyb[0].score).toBeGreaterThan(1 / 61); // ranked in both lists
    expect(await kb.hybrid('supply chain', { k: 5 })).toEqual(hyb);

    // Vectors were persisted with the model header and the record updated.
    const header = readVectorShardHeader(store.segments.get('vec:report') as ArrayBuffer);
    expect(header).toMatchObject({ modelId: embedder.modelId, dim: 128, dtype: 'fp32', docId: 'report' });
    expect((await store.getDoc('report'))?.embeddingModel).toBe(embedder.modelId);
  });

  it('reuses persisted vectors and re-embeds when the model changes', async () => {
    const first = createHashEmbedder({ dim: 64 });
    const { store, kb } = await setup({ embedder: first });
    await kb.whenEmbedded();
    const docCalls = first.calls.filter((c) => c.kind === 'document').length;
    expect(docCalls).toBeGreaterThan(0);

    const same = createHashEmbedder({ dim: 64 });
    const kb2 = createKbService(store, { embedder: same });
    await kb2.list();
    await kb2.whenEmbedded();
    expect(same.calls.filter((c) => c.kind === 'document')).toHaveLength(0);
    expect((await kb2.stats()).semanticReady).toBe(true);

    const other = createHashEmbedder({ dim: 64, modelId: 'other-model' });
    const kb3 = createKbService(store, { embedder: other });
    await kb3.list();
    await kb3.whenEmbedded();
    expect(other.calls.filter((c) => c.kind === 'document').length).toBe(docCalls);
    expect(readVectorShardHeader(store.segments.get('vec:report') as ArrayBuffer).modelId).toBe('other-model');
  });

  it('embeds pinned and recently read documents first, from a lazy embedder factory', async () => {
    const order: string[] = [];
    const base = createHashEmbedder({ dim: 32 });
    const embedder: Embedder = {
      modelId: base.modelId,
      dim: 32,
      async embed(texts, kind) {
        if (kind === 'document') order.push(texts[0].slice(0, 12));
        return base.embed(texts, kind);
      },
    };
    let created = 0;
    const store = createTestStore();
    await seedFixtures(store);
    const kb = createKbService(store, {
      embedBatchSize: 1,
      embedder: async () => {
        created++;
        return embedder;
      },
    });
    await kb.pin(['notes']);
    expect(created).toBe(0);
    await kb.read('deck', { page: 1 });
    await kb.whenEmbedded();
    expect(created).toBe(1);
    expect(order[0]).toBe('Weekly sync\n');
    const firstDeck = order.findIndex((t) => t.startsWith('Roadmap'));
    const firstReport = order.findIndex((t) => t.startsWith('Annual Repo'));
    expect(firstDeck).toBeLessThan(firstReport);
  });

  it('falls back to BM25 when the query embedding fails or times out', async () => {
    let failQueries = false;
    const base = createHashEmbedder({ dim: 32 });
    const embedder: Embedder = {
      modelId: 'flaky',
      dim: 32,
      async embed(texts, kind) {
        if (kind === 'query' && failQueries) return new Promise(() => undefined);
        return base.embed(texts, kind);
      },
    };
    const { kb } = await setup({ embedder, queryEmbedTimeoutMs: 20 });
    await kb.whenEmbedded();
    expect((await kb.semantic('pricing'))[0].source).toBe('semantic');
    failQueries = true;
    expect((await kb.semantic('pricing'))[0].source).toBe('bm25');
    expect((await kb.hybrid('pricing'))[0].source).toBe('bm25');
  });

  it('reports embedder failure and keeps answering with BM25', async () => {
    const { kb } = await setup({ embedder: async () => Promise.reject(new Error('no wasm')) });
    expect((await kb.semantic('pricing'))[0].source).toBe('bm25');
    await kb.whenEmbedded();
    expect(await kb.embedProgress()).toMatchObject({ state: 'error', error: 'no wasm' });
    expect((await kb.stats()).semanticReady).toBe(false);
  });
});

describe('KbService: remove', () => {
  it('drops the doc from stats, BM25 statistics, vectors and the store', async () => {
    const { kb, store } = await setup({ embedder: createHashEmbedder({ dim: 32 }) });
    await kb.whenEmbedded();
    const before = await kb.stats();
    const scoreBefore = (await kb.bm25('margins'))[0].score;
    const longChunks = (await kb.bm25('policy', { docs: ['long'], k: 100 })).length;
    await kb.remove('long');
    const after = await kb.stats();
    expect(after.docs).toBe(before.docs - 1);
    expect(after.chunks).toBe(before.chunks - longChunks);
    expect(after.embedded).toBe(after.chunks);
    expect(after.chars).toBeLessThan(before.chars);
    // N and avgdl changed, so the same hit scores differently.
    expect((await kb.bm25('margins'))[0].score).not.toBe(scoreBefore);
    expect((await kb.semantic('expense policy')).some((h) => h.docId === 'long')).toBe(false);
    expect(await store.getDoc('long')).toBeUndefined();
    expect(store.segments.has('bm25:long')).toBe(false);
    await expect(kb.read('long', { start: 0, end: 1 })).rejects.toThrow(/unknown or out-of-scope/);
  });

  it('matches a service built without the removed doc (statistics fully restored)', async () => {
    const { kb } = await setup();
    await kb.remove('long');
    const store2 = createTestStore();
    await seedFixtures(store2, FIXTURES.filter((f) => f.id !== 'long'));
    const fresh = createKbService(store2);
    expect(await kb.bm25('supply chain margins', { k: 10 })).toEqual(await fresh.bm25('supply chain margins', { k: 10 }));
  });
});

describe('KbService over the WS-B memory store', () => {
  it('loads, searches, embeds and removes through createMemoryStore', async () => {
    const { createMemoryStore } = await import('@/lib/kb/store');
    const store = createMemoryStore();
    const canons = await seedFixtures(store);
    const kb = createKbService(store, { embedder: createHashEmbedder({ dim: 32 }) });
    const hits = await kb.bm25('supply chain');
    expect(hits[0].docId).toBe('report');
    expectExactHits(hits, canons);
    await kb.whenEmbedded();
    expect((await kb.stats()).semanticReady).toBe(true);
    expect((await kb.hybrid('pricing plan'))[0].source).toBe('hybrid');
    await kb.remove('deck');
    expect((await kb.list()).map((d) => d.docId)).not.toContain('deck');
  });
});

describe('list over large libraries', () => {
  it('lists more than 1,000 docs when asked (the agent scopes kb.* to this list)', async () => {
    const { createTestStore, addDoc } = await import('./kb-service-helpers');
    const { createKbService } = await import('@/lib/kb/service/kb-service');
    const store = createTestStore();
    for (let i = 0; i < 1500; i++) await addDoc(store, { id: `d${i}`, name: `doc ${String(i).padStart(4, '0')}.md`, blocks: [{ kind: 'paragraph', text: i === 1400 ? 'The Enormous Radio is a short story.' : `filler ${i}` }] });
    const svc = createKbService(store);
    await svc.setScope(['c1']);
    expect(await svc.list({ limit: 100_000 })).toHaveLength(1500);
    expect(await svc.list()).toHaveLength(100);
    expect((await svc.grep('Enormous Radio')).map((h) => h.docId)).toEqual(['d1400']);
    svc.dispose();
  });
});
