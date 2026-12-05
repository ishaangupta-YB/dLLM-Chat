import { describe, expect, it } from 'vitest';
import { Bm25Index, TopK, compareHits, type IndexedChunk } from '@/lib/kb/index/bm25';
import { reciprocalRankFusion } from '@/lib/kb/index/fusion';
import { compileGrep, grep, unsafePatternReason } from '@/lib/kb/index/grep';
import type { Hit } from '@/lib/kb/types';

const chunks = (texts: string[]): IndexedChunk[] => {
  let at = 0;
  return texts.map((text, i) => {
    const c = { id: `c${i}`, start: at, end: at + text.length, text };
    at += text.length + 2;
    return c;
  });
};

describe('BM25', () => {
  const build = () => {
    const index = new Bm25Index();
    index.add('a', chunks(['The cat sat on the mat.', 'Dogs chase cats in the park.', 'Quarterly revenue grew strongly.']));
    index.add('b', chunks(['A mat for every cat lover.', 'Revenue, revenue, revenue: the quarterly report.']));
    return index;
  };

  it('ranks by term frequency and rarity with deterministic ties', () => {
    const index = build();
    const hits = index.search('cat mat', { k: 5 });
    expect(hits.map((h) => `${h.docId}:${h.chunkId}`).slice(0, 2).sort()).toEqual(['a:c0', 'b:c0']);
    expect(hits[0].matched.sort()).toEqual(['cat', 'mat']);
    expect(hits.every((h, i) => i === 0 || compareHits(hits[i - 1], h) <= 0)).toBe(true);
    const rev = index.search('quarterly revenue');
    expect(rev[0]).toMatchObject({ docId: 'b', chunkId: 'c1' });
  });

  it('returns span offsets of the chunk', () => {
    const index = build();
    const [hit] = index.search('park');
    expect(hit).toMatchObject({ docId: 'a', chunkId: 'c1', start: 25, end: 25 + 'Dogs chase cats in the park.'.length });
  });

  it('filters by document and ignores unknown terms', () => {
    const index = build();
    expect(index.search('cat', { docIds: ['b'] }).every((h) => h.docId === 'b')).toBe(true);
    expect(index.search('zebra')).toEqual([]);
    expect(index.search('the and of')).toEqual([]);
  });

  it('removes and re-adds documents, keeping statistics consistent', () => {
    const index = build();
    const before = index.search('revenue').map((h) => h.score);
    index.remove('b');
    expect(index.size.chunks).toBe(3);
    expect(index.search('revenue').every((h) => h.docId === 'a')).toBe(true);
    index.add('b', chunks(['A mat for every cat lover.', 'Revenue, revenue, revenue: the quarterly report.']));
    expect(index.search('revenue').map((h) => h.score)).toEqual(before);
    // Re-adding the same id replaces it rather than duplicating.
    index.add('b', chunks(['Only one chunk now.']));
    expect(index.size).toMatchObject({ docs: 2, chunks: 4 });
  });

  it('round-trips through a snapshot', () => {
    const index = build();
    const copy = Bm25Index.fromJSON(JSON.parse(JSON.stringify(index.toJSON())));
    expect(copy.search('cat mat revenue', { k: 10 })).toEqual(index.search('cat mat revenue', { k: 10 }));
    expect(copy.size).toEqual(index.size);
  });

  it('keeps only the best k', () => {
    const index = new Bm25Index();
    index.add('x', chunks(Array.from({ length: 200 }, (_, i) => `alpha ${'beta '.repeat(i % 7)} gamma${i}`)));
    const all = index.search('beta', { k: 1000 });
    const top = index.search('beta', { k: 5 });
    expect(top).toEqual(all.slice(0, 5));
  });
});

describe('TopK', () => {
  it('matches a full sort', () => {
    const items: Hit[] = Array.from({ length: 500 }, (_, i) => ({ docId: `d${i % 13}`, start: i, end: i + 1, score: (i * 7919) % 97 }));
    const heap = new TopK<Hit>(20, compareHits);
    items.forEach((h) => heap.push(h));
    expect(heap.sorted()).toEqual([...items].sort(compareHits).slice(0, 20));
  });
});

describe('reciprocal rank fusion', () => {
  it('rewards agreement between lists', () => {
    const h = (docId: string, start: number): Hit => ({ docId, start, end: start + 10, score: 0 });
    const fused = reciprocalRankFusion([
      [h('a', 0), h('b', 0), h('c', 0)],
      [h('b', 0), h('c', 0), h('d', 0)],
    ]);
    expect(fused.map((x) => x.docId)).toEqual(['b', 'c', 'a', 'd']);
    expect(fused[0].score).toBeCloseTo(1 / 62 + 1 / 61);
    expect(reciprocalRankFusion([[h('a', 0), h('b', 0)]], { limit: 1 })).toHaveLength(1);
  });
});

describe('grep', () => {
  const docs = [
    { docId: 'a', text: 'Invoice INV-2041 total $1,200. Invoice INV-2042 total $980.' },
    { docId: 'b', text: 'No invoices here, only receipts.' },
  ];

  it('returns exact offsets and context', () => {
    const res = grep(docs, 'INV-\\d+', { window: 6 });
    if ('error' in res) throw new Error(res.error);
    expect(res.hits.map((h) => h.match)).toEqual(['INV-2041', 'INV-2042']);
    for (const h of res.hits) expect(docs[0].text.slice(h.start, h.end)).toBe(h.match);
    expect(res.hits[0].before).toBe('voice ');
    expect(res.scannedDocs).toBe(2);
  });

  it('supports literal, case-sensitive and limits', () => {
    const lit = grep(docs, '$1,200.', { literal: true });
    expect('hits' in lit && lit.hits).toHaveLength(1);
    const cs = grep(docs, 'invoice', { ignoreCase: false });
    expect('hits' in cs && cs.hits.map((h) => h.docId)).toEqual(['b']);
    const lim = grep(docs, 'invoice', { limit: 1 });
    expect('hits' in lim && lim.truncated).toBe(true);
  });

  it('refuses dangerous or invalid patterns', () => {
    expect(unsafePatternReason('(a+)+$')).toMatch(/Nested quantifiers/);
    expect(unsafePatternReason('(\\w*x)*')).toMatch(/Nested quantifiers/);
    expect(unsafePatternReason('(a)\\1')).toMatch(/Backreferences/);
    expect(unsafePatternReason('x'.repeat(300))).toMatch(/longer/);
    expect(unsafePatternReason('INV-(\\d+)')).toBeNull();
    expect(compileGrep('[unclosed')).toHaveProperty('error');
    expect(grep(docs, '(a+)+')).toHaveProperty('error');
  });

  it('skips empty matches without looping', () => {
    const res = grep(docs, 'z*');
    expect('hits' in res && res.hits).toEqual([]);
  });

  it('stops at the time budget', () => {
    let t = 0;
    const res = grep(docs, 'invoice', { timeBudgetMs: 5, now: () => (t += 10) });
    expect('hits' in res && res.truncated).toBe(true);
  });
});
