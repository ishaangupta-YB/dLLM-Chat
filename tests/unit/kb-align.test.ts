import { describe, expect, it } from 'vitest';
import { alignQuote, criticalTokens, fuzzyFind } from '@/lib/kb/cite/align';
import { normalizeForMatch, toSourceRange } from '@/lib/kb/cite/normalize';

const doc = [
  'Section 4.2 — Termination.',
  'Either party may terminate this Agreement with 30 days’ written notice.',
  'The Supplier shall not be liable for indirect damages, including lost profits.',
  'Payments are due within 45 days of the invoice date; late payments accrue 1.5% interest per month.',
  'This effi­cient workﬂow was approved by Maria Alvarez in Q3 2025.',
  'The commit-\nment remains in force until termination.',
].join('\n\n');

describe('normalizeForMatch', () => {
  it('maps every output character back to the source', () => {
    const n = normalizeForMatch(doc);
    const i = n.text.indexOf('workflow');
    const [s, e] = toSourceRange(n, i, i + 'workflow'.length);
    expect(doc.slice(s, e)).toBe('workﬂow');
    const j = n.text.indexOf('commitment');
    const [s2, e2] = toSourceRange(n, j, j + 'commitment'.length);
    expect(doc.slice(s2, e2)).toBe('commit-\nment');
  });

  it('unifies quotes, dashes, whitespace and case', () => {
    expect(normalizeForMatch('  “Hello”  World — it’s  FINE… ').text).toBe('"hello" world - it\'s fine...');
  });
});

describe('alignQuote', () => {
  it('finds exact quotes', () => {
    const q = 'Either party may terminate this Agreement';
    const r = alignQuote(doc, q);
    expect(r).toMatchObject({ tier: 'exact', score: 1 });
    expect(doc.slice(r.start, r.end)).toBe(q);
  });

  it('prefers the occurrence nearest the hint', () => {
    const text = 'alpha beta. alpha beta. alpha beta.';
    expect(alignQuote(text, 'alpha beta', { hint: 14 }).start).toBe(12);
    expect(alignQuote(text, 'alpha beta', { hint: 30 }).start).toBe(24);
  });

  it('finds quotes that differ only by typography, case or hyphenation', () => {
    const r = alignQuote(doc, "with 30 days' written notice");
    expect(r.tier).toBe('normalized');
    expect(doc.slice(r.start, r.end)).toBe('with 30 days’ written notice');
    const r2 = alignQuote(doc, 'this efficient workflow was approved');
    expect(r2.tier).toBe('normalized');
    expect(doc.slice(r2.start, r2.end)).toBe('This effi­cient workﬂow was approved');
    const r3 = alignQuote(doc, 'The commitment remains in force');
    expect(r3.tier).toBe('normalized');
    expect(doc.slice(r3.start, r3.end)).toBe('The commit-\nment remains in force');
  });

  it('accepts small paraphrase-free slips fuzzily', () => {
    const r = alignQuote(doc, 'The Supplier shall not be liable for indirect damage, including lost profits');
    expect(r.tier).toBe('fuzzy');
    expect(r.score).toBeGreaterThanOrEqual(0.92);
    expect(doc.slice(r.start, r.end)).toContain('indirect damages, including lost profits');
  });

  it('rejects fuzzy matches that change numbers, negations or names', () => {
    const num = alignQuote(doc, 'Payments are due within 46 days of the invoice date');
    expect(num.tier).toBe('none');
    expect(num.reason).toMatch(/"46"/);
    const neg = alignQuote(doc, 'The Supplier shall be liable for indirect damages, including lost profits');
    // Dropping "not" is a 4-character edit; still above the threshold, so the negation check must catch it.
    expect(neg.tier).toBe('none');
    expect(neg.reason).toMatch(/"not"/);
    const name = alignQuote(doc, 'This efficient workflow was approved by Mario Alvarez in Q3 2025');
    expect(name.tier).toBe('none');
    const droppedNumber = alignQuote(doc, 'late payments accrue 1.5% interest per mon');
    expect(droppedNumber.tier).not.toBe('none');
  });

  it('returns none for unrelated or empty quotes', () => {
    expect(alignQuote(doc, 'Completely unrelated sentence about penguins in Antarctica.').tier).toBe('none');
    expect(alignQuote(doc, '   ').tier).toBe('none');
  });
});

describe('criticalTokens and fuzzyFind', () => {
  it('extracts numbers, negations and mid-sentence names', () => {
    expect(criticalTokens("Maria said revenue didn't reach 1.5% in Q3 for Acme.")).toEqual(
      expect.arrayContaining(['1.5%', "didn't", 'q3', 'acme']),
    );
    expect(criticalTokens('Revenue grew.')).toEqual([]);
  });

  it('finds the best approximate substring', () => {
    const r = fuzzyFind('xxxx hello wrld yyyy', 'hello world');
    expect(r).toMatchObject({ distance: 1 });
    expect('xxxx hello wrld yyyy'.slice(r!.start, r!.end)).toBe('hello wrld');
  });
});
