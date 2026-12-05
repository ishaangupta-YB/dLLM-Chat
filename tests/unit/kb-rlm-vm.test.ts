// QuickJS sandbox: isolation, limits, persistence, determinism, host calls.
import { afterEach, describe, expect, it } from 'vitest';
import { createQuickJsVm, type HostFn, type RlmVm } from '@/lib/kb/rlm/vm';

const calls: { name: string; args: unknown[] }[] = [];
const host: HostFn = async (name, args) => {
  calls.push({ name, args });
  if (name === 'kb.grep') return { ok: true, value: [{ docId: 'd1', start: 0, end: 4, text: 'leave', docName: 'a.md' }] };
  if (name === 'kb.bm25') return { ok: true, handle: { id: 'hits_1', kind: 'hits', length: 100, preview: [{ docId: 'd1', start: 0, end: 1, text: 'p0' }] } };
  if (name === 'expand') {
    const o = (args[1] ?? {}) as { offset?: number; limit?: number };
    return { ok: true, value: Array.from({ length: o.limit ?? 1 }, (_, i) => ({ docId: 'd1', start: (o.offset ?? 0) + i, end: (o.offset ?? 0) + i + 1, text: `p${(o.offset ?? 0) + i}` })) };
  }
  if (name === 'submit') return { ok: true, submitted: true };
  return { ok: false, error: `no ${name}` };
};

let vm: RlmVm | null = null;
afterEach(() => {
  vm?.dispose();
  vm = null;
  calls.length = 0;
});
const make = async (opts = {}) => (vm = await createQuickJsVm(host, { cpuMs: 300, ...opts }));

describe('QuickJS sandbox', () => {
  it('has no fetch, timers, Date, require, process or imports', async () => {
    const v = await make();
    const r = await v.run(
      'print(typeof fetch, typeof setTimeout, typeof setInterval, typeof Date, typeof require, typeof process, typeof XMLHttpRequest, typeof WebAssembly, typeof __rlm_host)',
    );
    expect(r.stdout.trim()).toBe('undefined undefined undefined undefined undefined undefined undefined undefined undefined');
    await v.run('var st = "pending"; import("fs").then(() => { st = "loaded"; }, () => { st = "rejected"; });');
    expect((await v.run('st')).value).not.toMatch(/loaded/);
  });

  it('constructor escapes reach only the sandbox global', async () => {
    const v = await make();
    const r = await v.run(`const g = (function(){}).constructor("return this")();
print(typeof g.process, typeof g.require, typeof g.fetch, g === globalThis);
const g2 = [].constructor.constructor("return typeof process")();
print(g2);`);
    expect(r.stdout.trim()).toBe('undefined undefined undefined true\nundefined');
  });

  it('primitives are frozen and the host bridge is hidden', async () => {
    const v = await make();
    const r = await v.run(`try { kb.grep = () => 1; } catch (e) {}
try { globalThis.kb = {}; } catch (e) {}
try { Object.defineProperty(kb, "grep", {value: 1}); } catch (e) { print("locked"); }
print(typeof kb.grep, Object.isFrozen(kb));`);
    expect(r.stdout).toContain('locked');
    expect(r.stdout).toMatch(/function true/);
    const hits = await v.run('kb.grep("leave").length');
    expect(hits.value).toBe('1');
  });

  it('interrupts an infinite loop at the CPU deadline and keeps earlier variables', async () => {
    const v = await make();
    await v.run('var keep = 42;');
    const t0 = performance.now();
    const r = await v.run('while (true) {}');
    expect(r.errorKind).toBe('interrupted');
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(v.broken).toBe(false);
    const after = await v.run('keep + 1');
    expect(after.value).toBe('43');
  });

  it('catches out-of-memory and stack overflow inside the guest', async () => {
    const v = await make({ memoryBytes: 16 * 1024 * 1024 });
    const oom = await v.run('const big = []; while (true) big.push("x".repeat(100000));');
    expect(['memory', 'runtime', 'interrupted']).toContain(oom.errorKind);
    const deep = await v.run('function f(n) { return f(n + 1) + 1; } f(0);');
    expect(deep.ok).toBe(false);
    expect(deep.error).toMatch(/stack|recursion/i);
    expect((await v.run('1 + 1')).value).toBe('2');
  });

  it('variables persist across cells; top-level const can be redeclared', async () => {
    const v = await make();
    await v.run('const hits = kb.grep("x"); function twice(n) { return n * 2; }');
    const r = await v.run('const hits = [1, 2, 3]; twice(hits.length)');
    expect(r.value).toBe('6');
    expect(await v.vars()).toEqual(expect.arrayContaining(['hits', 'twice']));
  });

  it('seeds Math.random deterministically', async () => {
    const a = await createQuickJsVm(host, { seed: 7 });
    const b = await createQuickJsVm(host, { seed: 7 });
    const c = await createQuickJsVm(host, { seed: 8 });
    const code = '[Math.random(), Math.random()].join(",")';
    const [ra, rb, rc] = await Promise.all([a.run(code), b.run(code), c.run(code)]);
    expect(ra.value).toBe(rb.value);
    expect(ra.value).not.toBe(rc.value);
    a.dispose();
    b.dispose();
    c.dispose();
  });

  it('large results arrive as handles with index access and expand()', async () => {
    const v = await make();
    const r = await v.run(`const h = kb.bm25("q");
print(h.length, h[5].text, h.slice(0, 2).length, h[100] === undefined);
h`);
    expect(r.stdout.trim()).toBe('100 p5 2 true');
    expect(r.value).toMatch(/\$hits_1/);
    expect(calls.filter((c) => c.name === 'expand').length).toBeGreaterThan(0);
  });

  it('formats numbers with en-US grouping (no Intl in QuickJS)', async () => {
    const v = await make();
    const r = await v.run('[(12 * 84000).toLocaleString("en-US"), (-1234.5).toLocaleString(), (0.125).toLocaleString("en-US", {maximumFractionDigits: 2})].join(" ")');
    expect(r.value).toBe('1,008,000 -1,234.5 0.13');
  });

  it('host failures come back as Failed values, not exceptions', async () => {
    const v = await make();
    const r = await v.run('const x = kb.outline("nope"); print(isFailed(x), String(x))');
    expect(r.stdout.trim()).toBe('true Failed(no kb.outline)');
  });

  it('submit() ends the cell', async () => {
    const v = await make();
    const r = await v.run('print("before"); submit({answer: "a"}); print("after");');
    expect(r.submitted).toBe(true);
    expect(r.stdout).toContain('before');
    expect(r.stdout).not.toContain('after');
  });

  it('compile() reports syntax errors without running anything', async () => {
    const v = await make();
    const c = await v.compile('const x = ;');
    expect(c.ok).toBe(false);
    expect(calls).toHaveLength(0);
    expect((await v.compile('kb.grep("a")')).ok).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('measures context creation and per-cell overhead', async () => {
    const t0 = performance.now();
    const v = await make();
    const created = performance.now() - t0;
    await v.run('1');
    const t1 = performance.now();
    const N = 50;
    for (let i = 0; i < N; i++) await v.run(`var v${i} = ${i};`);
    const perCell = (performance.now() - t1) / N;
    const t2 = performance.now();
    await v.run('for (let i = 0; i < 20; i++) kb.grep("x");');
    const perHostCall = (performance.now() - t2) / 20;
    console.log(`[kb-rlm-vm] create ${created.toFixed(1)} ms, per cell ${perCell.toFixed(2)} ms, per host call ${perHostCall.toFixed(2)} ms`);
    expect(created).toBeLessThan(2000);
    expect(perCell).toBeLessThan(50);
  });
});
