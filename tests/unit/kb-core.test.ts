import { describe, expect, it } from 'vitest';
import { blockIndexAt, buildCanon, formatLocator, isValidSpan, locate, normalizeBlockText, sliceSpan } from '@/lib/kb/canon';
import { chunkDoc, windowBlock } from '@/lib/kb/chunk';
import { stem, tokenize } from '@/lib/kb/index/tokenize';
import type { BlockInput } from '@/lib/kb/types';

const pdfBlocks: BlockInput[] = [
  { kind: 'heading', level: 1, text: '# Annual Report', page: 1 },
  { kind: 'paragraph', text: 'Revenue grew 12% to $4.2M in 2025.', page: 1, bbox: [72, 100, 520, 120] },
  { kind: 'heading', level: 2, text: '## Risks', page: 2 },
  { kind: 'paragraph', text: '  ', page: 2 },
  { kind: 'paragraph', text: 'Supply\r\nchain delays​ persisted.  ', page: 2 },
  { kind: 'heading', level: 2, text: '## Outlook', page: 3 },
  { kind: 'paragraph', text: 'We expect margins to improve.', page: 3 },
];

describe('canonical text', () => {
  const doc = buildCanon('d1', pdfBlocks);

  it('joins non-empty blocks with blank lines and records exact offsets', () => {
    expect(doc.blocks).toHaveLength(6);
    for (const b of doc.blocks) expect(doc.text.slice(b.start, b.end)).toBe(b.text);
    expect(doc.text).toContain('Supply\nchain delays persisted.');
    expect(doc.text.split('\n\n')).toHaveLength(6);
  });

  it('tracks heading trails', () => {
    expect(doc.blocks[1].headingPath).toEqual(['Annual Report']);
    expect(doc.blocks[3].headingPath).toEqual(['Annual Report', 'Risks']);
    expect(doc.blocks[5].headingPath).toEqual(['Annual Report', 'Outlook']);
  });

  it('normalises block text', () => {
    expect(normalizeBlockText('﻿a \r\nb\n\n\n\nc ')).toBe('a\nb\n\nc');
    expect(normalizeBlockText('café')).toBe('café');
  });

  it('locates spans to pages, page ranges and boxes', () => {
    const at = doc.text.indexOf('12%');
    expect(locate(doc, { docId: 'd1', start: at, end: at + 3 })).toMatchObject({ page: 1, bboxes: [[72, 100, 520, 120]] });
    const from = doc.text.indexOf('Revenue');
    const to = doc.text.indexOf('persisted') + 9;
    const loc = locate(doc, { docId: 'd1', start: from, end: to });
    expect(loc).toMatchObject({ page: 1, pageEnd: 2 });
    expect(formatLocator(loc)).toBe('pp. 1–2');
    // Offsets inside the separator resolve to the block before it.
    expect(blockIndexAt(doc, doc.blocks[1].end + 1)).toBe(1);
  });

  it('counts lines for plain-text locators', () => {
    const md = buildCanon('m', [{ kind: 'code', text: 'one\ntwo\nthree', line: 10 }]);
    const at = md.text.indexOf('three');
    expect(locate(md, { docId: 'm', start: at, end: at + 5 }).line).toBe(12);
  });

  it('rejects invalid spans', () => {
    expect(isValidSpan(doc, { docId: 'd1', start: 0, end: 5 })).toBe(true);
    expect(isValidSpan(doc, { docId: 'd2', start: 0, end: 5 })).toBe(false);
    expect(isValidSpan(doc, { docId: 'd1', start: 5, end: 5 })).toBe(false);
    expect(isValidSpan(doc, { docId: 'd1', start: 0, end: doc.text.length + 1 })).toBe(false);
    expect(() => sliceSpan(doc, { docId: 'd1', start: -1, end: 2 })).toThrow(RangeError);
  });
});

describe('chunking', () => {
  it('packs blocks by section and never crosses a heading', () => {
    const doc = buildCanon('d1', pdfBlocks);
    const chunks = chunkDoc(doc, { targetWords: 50 });
    expect(chunks.map((c) => c.headingPath.at(-1))).toEqual(['Annual Report', 'Risks', 'Outlook']);
    for (const c of chunks) {
      const text = doc.text.slice(c.start, c.end);
      expect(text).toBe(text.trim());
      expect(c.docId).toBe('d1');
    }
  });

  it('windows a very long block at sentence ends within the word cap', () => {
    const sentence = (i: number) => `Sentence number ${i} has exactly eight words here.`;
    const long = Array.from({ length: 60 }, (_, i) => sentence(i)).join(' ');
    const doc = buildCanon('d', [{ kind: 'paragraph', text: long }]);
    const chunks = chunkDoc(doc, { targetWords: 40, maxWords: 64 });
    expect(chunks.length).toBeGreaterThan(5);
    for (const c of chunks) {
      const text = doc.text.slice(c.start, c.end);
      expect(text.split(/\s+/).length).toBeLessThanOrEqual(64);
      expect(text.endsWith('.')).toBe(true);
    }
    // Windows cover the block without gaps between words.
    const covered = chunks.map((c) => doc.text.slice(c.start, c.end)).join(' ');
    expect(covered).toBe(long);
  });

  it('falls back to word windows when there are no sentence ends', () => {
    const text = Array.from({ length: 100 }, (_, i) => `w${i}`).join(' ');
    const windows = windowBlock(text, 30, 40);
    expect(windows.map(([s, e]) => text.slice(s, e).split(' ').length)).toEqual([30, 30, 30, 10]);
  });
});

describe('tokenizer', () => {
  it('folds case and accents, drops stopwords and stems plurals', () => {
    expect(tokenize('The Cafés and their Policies')).toEqual(['cafe', 'policy']);
    expect(stem('boxes')).toBe('box');
    expect(stem('class')).toBe('class');
    expect(stem('status')).toBe('status');
    expect(stem('analysis')).toBe('analysis');
  });

  it('keeps numbers and splits on punctuation', () => {
    expect(tokenize('Q3-2025 revenue: $4.2M (12%)')).toEqual(['q3', '2025', 'revenue', '4', '2m', '12']);
  });

  it('turns CJK runs into bigrams and splits mixed runs', () => {
    expect(tokenize('知识库')).toEqual(['知识', '识库']);
    expect(tokenize('iPhone手机')).toEqual(['iphone', '手机']);
    expect(tokenize('日')).toEqual(['日']);
  });
});
