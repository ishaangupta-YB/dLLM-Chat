import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const { runBatch } = await import('@/lib/agent/runtime');
import type { AgentTool } from '@/lib/agent/types';

const tool = (name: string, sequential = false): AgentTool => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
  sequential,
  execute: async () => ({ content: '' }),
});

const byName = new Map(
  [tool('search'), tool('read_file'), tool('write_file', true), tool('check', true)].map((t) => [t.name, t]),
);
const call = (name: string, i: number) => ({ id: `c${i}`, name, args: '{}' });

/** Runs a batch with timed fake tools and records start/end order. */
async function trace(names: string[]) {
  const log: string[] = [];
  let active = 0;
  let maxActive = 0;
  const calls = names.map(call);
  const out = await runBatch(calls, byName, async (c) => {
    active++;
    maxActive = Math.max(maxActive, active);
    log.push(`start ${c.id}`);
    await new Promise((r) => setTimeout(r, 15));
    log.push(`end ${c.id}`);
    active--;
    return c.id;
  });
  return { out, log, maxActive };
}

describe('runBatch (parallel read-only, ordered sequential tools)', () => {
  it('runs read-only calls in parallel', async () => {
    const { out, maxActive } = await trace(['search', 'search', 'read_file']);
    expect(out).toEqual(['c0', 'c1', 'c2']);
    expect(maxActive).toBe(3);
  });

  it('a sequential call waits for earlier calls and blocks later ones; results keep call order', async () => {
    const { out, log } = await trace(['read_file', 'read_file', 'write_file', 'write_file', 'check', 'read_file']);
    expect(out).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5']);
    const at = (s: string) => log.indexOf(s);
    expect(at('start c2')).toBeGreaterThan(at('end c0'));
    expect(at('start c2')).toBeGreaterThan(at('end c1'));
    expect(at('start c3')).toBeGreaterThan(at('end c2'));
    expect(at('start c4')).toBeGreaterThan(at('end c3'));
    expect(at('start c5')).toBeGreaterThan(at('end c4'));
  });

  it('unknown tools are treated as parallel (the runtime reports them as errors)', async () => {
    const { maxActive } = await trace(['nope', 'search']);
    expect(maxActive).toBe(2);
  });
});
