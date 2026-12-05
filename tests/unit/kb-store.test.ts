import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCanon } from '@/lib/kb/canon';
import type { KbCollection, KbDocRecord } from '@/lib/kb/contracts';
import { closeKbDb, createBrowserStore, createMemoryStore, openKbDb, segmentDocId, type KbStoreExt } from '@/lib/kb/store';
import { hasRoomFor, isPersisted, requestPersistence, storageEstimate } from '@/lib/kb/store/persist';
import { FakeDir } from '../fixtures/kb/fake-opfs';

let dbn = 0;
const freshName = () => `kb-store-test-${process.pid}-${dbn++}`;

const coll = (id: string, at = 1): KbCollection => ({ id, name: id, createdAt: at, updatedAt: at, egressMode: 'snippets' });
const doc = (id: string, over: Partial<KbDocRecord> = {}): KbDocRecord => ({
  id,
  collectionId: 'c1',
  name: `${id}.txt`,
  mime: 'text/plain',
  format: 'text',
  bytes: 10,
  sha256: `sha-${id}`,
  createdAt: 1,
  updatedAt: 1,
  status: 'ready',
  chars: 0,
  pipelineVersion: 1,
  ...over,
});

type Variant = { name: string; make: () => { store: KbStoreExt; root?: FakeDir; dbName?: string } };

// Small inline caps so the blob (OPFS / IndexedDB) paths are exercised.
const caps = { canonInlineMax: 2_000, segmentInlineMax: 1_000 };

const variants: Variant[] = [
  { name: 'memory', make: () => ({ store: createMemoryStore(caps) }) },
  {
    name: 'dexie + IndexedDB blobs (OPFS fallback)',
    make: () => {
      const dbName = freshName();
      return { store: createBrowserStore({ dbName, blobs: 'auto', ...caps }), dbName };
    },
  },
  {
    name: 'dexie + OPFS (createWritable)',
    make: () => {
      const root = new FakeDir();
      const dbName = freshName();
      return { store: createBrowserStore({ dbName, opfsRoot: root, ...caps }), root, dbName };
    },
  },
  {
    name: 'dexie + OPFS (sync access handles only)',
    make: () => {
      const root = new FakeDir({ writable: false });
      const dbName = freshName();
      return { store: createBrowserStore({ dbName, opfsRoot: root, ...caps }), root, dbName };
    },
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(variants)('KbStore: $name', ({ make }) => {
  it('stores collections and docs, lists by collection and finds by sha', async () => {
    const { store } = make();
    await store.putCollection(coll('c2', 2));
    await store.putCollection(coll('c1', 1));
    expect((await store.listCollections()).map((c) => c.id)).toEqual(['c1', 'c2']);

    await store.putDoc(doc('a', { createdAt: 2, status: 'error', sha256: 'same' }));
    await store.putDoc(doc('b', { createdAt: 1, sha256: 'same' }));
    await store.putDoc(doc('c', { collectionId: 'c2' }));
    expect((await store.listDocs('c1')).map((d) => d.id)).toEqual(['b', 'a']);
    expect((await store.listDocs()).map((d) => d.id).sort()).toEqual(['a', 'b', 'c']);
    expect((await store.findBySha('c1', 'same'))?.id).toBe('b'); // ready wins over error
    expect(await store.findBySha('c2', 'same')).toBeUndefined();
    const got = await store.getDoc('a');
    expect(got?.status).toBe('error');
    // Returned records are copies.
    got!.status = 'ready';
    expect((await store.getDoc('a'))?.status).toBe('error');
  });

  it('round-trips original bytes', async () => {
    const { store } = make();
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    await store.putOriginal('a', new Blob([bytes], { type: 'application/pdf' }));
    const back = await store.getOriginal('a');
    expect(new Uint8Array(await back!.arrayBuffer())).toEqual(bytes);
    expect(await store.getOriginal('missing')).toBeUndefined();
  });

  it('round-trips small (inline) and large (blob) canon with exact block slices', async () => {
    const { store } = make();
    const small = buildCanon('s', [
      { kind: 'heading', level: 1, text: '# Title', page: 1 },
      { kind: 'paragraph', text: 'Body with emoji 😀 and café.', page: 1, bbox: [1, 2, 3, 4] },
    ]);
    await store.putCanon(small);
    expect(await store.getCanon('s')).toEqual(small);

    const big = buildCanon(
      'b',
      Array.from({ length: 200 }, (_, i) => ({ kind: 'paragraph' as const, text: `Paragraph ${i} ${'x'.repeat(40)}`, line: i * 2 + 1 })),
    );
    await store.putCanon(big);
    const back = await store.getCanon('b');
    expect(back).toEqual(big);
    for (const b of back!.blocks) expect(back!.text.slice(b.start, b.end)).toBe(b.text);
    // Overwrite (manifest swap) keeps the latest version readable.
    const big2 = buildCanon('b', [...big.blocks.map((b) => ({ kind: b.kind, text: b.text })), { kind: 'paragraph', text: 'tail' }]);
    await store.putCanon(big2);
    expect((await store.getCanon('b'))?.text.endsWith('tail')).toBe(true);
    expect(await store.getCanon('nope')).toBeUndefined();
  });

  it('stores string and binary segments inline and in the blob store', async () => {
    const { store } = make();
    await store.putSegment('bm25:a', '{"v":1}');
    await store.putSegment('vec:a:model', new Uint8Array([1, 2, 3]).buffer);
    const bigText = 'y'.repeat(5_000);
    await store.putSegment('chunks:a', bigText);
    const bigBin = new Uint8Array(4_000).map((_, i) => i % 251);
    await store.putSegment('bin:a', bigBin.buffer);
    expect(await store.getSegment('bm25:a')).toBe('{"v":1}');
    expect(new Uint8Array((await store.getSegment('vec:a:model')) as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
    expect(await store.getSegment('chunks:a')).toBe(bigText);
    expect(new Uint8Array((await store.getSegment('bin:a')) as ArrayBuffer)).toEqual(bigBin);
    await store.putSegment('chunks:a', 'small now');
    expect(await store.getSegment('chunks:a')).toBe('small now');
    await store.deleteSegment('bm25:a');
    expect(await store.getSegment('bm25:a')).toBeUndefined();
  });

  it('deleteDoc removes the record, canon, original and every segment of the doc', async () => {
    const { store, root } = make();
    await store.putDoc(doc('a'));
    await store.putDoc(doc('b'));
    await store.putOriginal('a', new Blob(['hello']));
    await store.putCanon(buildCanon('a', Array.from({ length: 100 }, (_, i) => ({ kind: 'paragraph' as const, text: `p${i} ${'z'.repeat(30)}` }))));
    await store.putSegment('bm25:a', 'q'.repeat(3_000));
    await store.putSegment('meta:a', '{}');
    await store.putSegment('bm25:b', 'keep');
    await store.deleteDoc('a');
    expect(await store.getDoc('a')).toBeUndefined();
    expect(await store.getCanon('a')).toBeUndefined();
    expect(await store.getOriginal('a')).toBeUndefined();
    expect(await store.getSegment('bm25:a')).toBeUndefined();
    expect(await store.getSegment('meta:a')).toBeUndefined();
    expect(await store.getSegment('bm25:b')).toBe('keep');
    if (root) expect(root.paths().filter((p) => p.includes('/a'))).toEqual([]);
  });

  it('deleteCollection cascades to its docs', async () => {
    const { store } = make();
    await store.putCollection(coll('c1'));
    await store.putDoc(doc('a'));
    await store.putDoc(doc('x', { collectionId: 'c9' }));
    await store.putSegment('bm25:a', 's');
    await store.deleteCollection('c1');
    expect(await store.listCollections()).toEqual([]);
    expect(await store.getDoc('a')).toBeUndefined();
    expect(await store.getSegment('bm25:a')).toBeUndefined();
    expect(await store.getDoc('x')).toBeDefined();
  });
});

describe('browser store specifics', () => {
  it('falls back to IndexedDB blobs when OPFS is unavailable (Node has no navigator.storage)', async () => {
    const dbName = freshName();
    const store = createBrowserStore({ dbName, ...caps });
    expect(await store.blobKind()).toBe('idb');
    await store.putOriginal('a', new Blob(['bytes']));
    const db = openKbDb({ name: dbName });
    expect(await db.blobs.get('orig/a')).toBeDefined();
  });

  it('falls back when OPFS exists but refuses writes', async () => {
    vi.stubGlobal('navigator', {
      storage: {
        getDirectory: async () => ({
          kind: 'directory',
          getDirectoryHandle: async () => {
            throw Object.assign(new Error('denied'), { name: 'SecurityError' });
          },
        }),
      },
    });
    const store = createBrowserStore({ dbName: freshName() });
    expect(await store.blobKind()).toBe('idb');
  });

  it('uses OPFS from navigator.storage when it works, with a manifest swap on overwrite', async () => {
    const top = new FakeDir();
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => top } });
    const store = createBrowserStore({ dbName: freshName(), ...caps });
    expect(await store.blobKind()).toBe('opfs');
    await store.putOriginal('d1', new Blob(['orig']));
    await store.putSegment('bm25:d1', 'a'.repeat(2_000));
    const first = top.paths().filter((p) => p.startsWith('dllm-kb/seg/'));
    expect(first).toHaveLength(1);
    await store.putSegment('bm25:d1', 'b'.repeat(2_000));
    const second = top.paths().filter((p) => p.startsWith('dllm-kb/seg/'));
    expect(second).toHaveLength(1);
    expect(second[0]).not.toBe(first[0]);
    expect(await store.getSegment('bm25:d1')).toBe('b'.repeat(2_000));
    expect(top.paths()).toContain('dllm-kb/orig/d1');
  });

  it('persists across database handles', async () => {
    const dbName = freshName();
    const a = createBrowserStore({ dbName });
    await a.putDoc(doc('p'));
    await a.putCanon(buildCanon('p', [{ kind: 'paragraph', text: 'kept' }]));
    closeKbDb(dbName);
    const b = createBrowserStore({ dbName });
    expect((await b.getDoc('p'))?.name).toBe('p.txt');
    expect((await b.getCanon('p'))?.text).toBe('kept');
  });

  it('declares the agent tables with their keys', async () => {
    const db = openKbDb({ name: freshName() });
    await db.events.bulkPut([
      { runId: 'r1', seq: 2, kind: 'state', at: 2 },
      { runId: 'r1', seq: 1, kind: 'state', at: 1 },
      { runId: 'r2', seq: 1, kind: 'state', at: 1 },
    ]);
    expect((await db.events.where('runId').equals('r1').sortBy('seq')).map((e) => e.seq)).toEqual([1, 2]);
    expect(await db.events.get(['r1', 2])).toMatchObject({ kind: 'state' });
    const id = await db.egress.add({ runId: 'r1', chatId: 'c', chars: 10, purpose: 'llm', docIds: ['d'], at: 1 });
    expect(typeof id).toBe('number');
    await db.toolResults.put({ stepId: 's1', runId: 'r1', tool: 'kb.read', args: '{}', result: { ok: 1 }, at: 1 });
    await db.runs.put({ runId: 'r1', chatId: 'c', question: 'q', state: 'explore', settings: {}, createdAt: 1, updatedAt: 1 });
    await db.chatMemory.put({ chatId: 'c', scratchpad: '', evidence: [], updatedAt: 1 });
    await db.kbMemory.put({ id: 'm1', collectionId: 'c1', kind: 'entity', key: 'ACME', text: 'note', updatedAt: 1 });
    await db.pendingApprovals.put({ id: 'ap1', runId: 'r1', chatId: 'c', request: { id: 'ap1', kind: 'clarify', title: 't', detail: 'd' }, createdAt: 1 });
    expect(await db.kbMemory.where('[collectionId+kind+key]').equals(['c1', 'entity', 'ACME']).count()).toBe(1);
    expect(db.tables.map((t) => t.name).sort()).toEqual(
      ['blobs', 'canon', 'chatMemory', 'collections', 'docs', 'egress', 'events', 'kbMemory', 'pendingApprovals', 'runs', 'segments', 'toolResults'].sort(),
    );
  });

  it('parses the doc id out of segment names', () => {
    expect(segmentDocId('bm25:d1')).toBe('d1');
    expect(segmentDocId('vec:d1:arctic')).toBe('d1');
    expect(segmentDocId('global')).toBeUndefined();
  });
});

describe('persistence helpers', () => {
  it('are no-ops without navigator.storage', async () => {
    expect(await requestPersistence()).toBe(false);
    expect(await isPersisted()).toBe(false);
    expect(await storageEstimate()).toBeNull();
    expect(await hasRoomFor(1e12)).toBe(true);
  });

  it('call through to the StorageManager', async () => {
    const persist = vi.fn(async () => true);
    vi.stubGlobal('navigator', { storage: { persist, persisted: async () => false, estimate: async () => ({ usage: 50, quota: 100 }) } });
    expect(await requestPersistence()).toBe(true);
    expect(persist).toHaveBeenCalledOnce();
    expect(await storageEstimate()).toEqual({ usage: 50, quota: 100, fraction: 0.5, persisted: false });
    expect(await hasRoomFor(30)).toBe(true);
    expect(await hasRoomFor(45)).toBe(false);
  });
});
