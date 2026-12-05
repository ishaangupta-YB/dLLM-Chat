import { describe, expect, it } from 'vitest';
import { passageInContext } from '@/lib/kb/cite/verify';

const canon = '# Atlas-7 spec\n\n## Specifications\n\n| Property | Value |\n|---|---|\n| Payload | 1,450 kg |\n| Top speed | 2.2 m/s |';
const quote = '| Payload | 1,450 kg |';
const start = canon.indexOf(quote);

describe('passageInContext (G9 verifier view)', () => {
  it('marks the cited words inside their context, under the document name and headings', () => {
    const p = passageInContext({ docName: 'spec.md', start, end: start + quote.length, quote, locator: { headingPath: ['Atlas-7 spec', 'Specifications'] } }, canon);
    expect(p.split('\n')[0]).toBe('Document: spec.md › Atlas-7 spec › Specifications');
    expect(p).toContain(`[[${quote}]]`);
    expect(p).toContain('# Atlas-7 spec');
    expect(p).toContain('| Top speed | 2.2 m/s |');
  });

  it('clips long context to whole lines with ellipses', () => {
    const long = `${'intro line\n'.repeat(80)}${quote}\n${'outro line\n'.repeat(80)}`;
    const s = long.indexOf(quote);
    const p = passageInContext({ docName: 'x.md', start: s, end: s + quote.length, quote }, long, 50);
    const body = p.split('\n').slice(1).join('\n');
    expect(body.startsWith('…intro line')).toBe(true);
    expect(body.endsWith('outro line…')).toBe(true);
    expect(p.length).toBeLessThan(200);
  });

  it('falls back to the bare quote when the canonical text no longer matches', () => {
    expect(passageInContext({ docName: 'x.md', start: 0, end: 5, quote: 'stale' }, 'other text')).toBe('Document: x.md\n[[stale]]');
  });
});

describe('derived numbers', async () => {
  const { derivable, numbersIn } = await import('@/lib/kb/cite/verify');
  it('reads numbers with thousands separators and decimals, ignoring citation tokens', () => {
    expect(numbersIn('12 robots × 84,000 USD = 1,008,000 USD [c1], 4.2% [c2]')).toEqual([12, 84000, 1008000, 4.2]);
  });
  it('accepts one arithmetic step or a sum over cited figures, and rejects others', () => {
    const pool = new Set([12, 84000, 450]);
    expect(derivable(1008000, pool)).toBe(true);
    expect(derivable(5400, pool)).toBe(true);
    expect(derivable(84462, pool)).toBe(true);
    expect(derivable(1000000, pool)).toBe(false);
  });
});
