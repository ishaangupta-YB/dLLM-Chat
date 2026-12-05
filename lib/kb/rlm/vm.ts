// QuickJS-WASM sandbox for model-written cells (report §2 "The sandboxed RLM
// runtime gives model code capabilities, not authority").
//
// - Asyncify build: guest code calls host primitives synchronously (no
//   await), the WASM stack is unwound while the host awaits. Asyncify can
//   suspend only one call per WASM module, so every VM gets its own module
//   (child agents run while their parent's VM is suspended in rlm()).
// - Limits: setMemoryLimit, setMaxStackSize (256 KB: larger stacks overflow
//   the host stack under Asyncify), and an interrupt handler with a CPU
//   deadline per cell that does not count time spent waiting on the host.
//   QuickJS interrupts are uncatchable, so `while(1){try{}catch{}}` stops too,
//   and global variables survive.
// - No ambient authority: QuickJS has no fetch, timers, storage, workers or
//   postMessage; the Date intrinsic is not installed; Math.random is seeded.
// - Runs in-process (Node tests, or inside the VM worker); see vm-client.ts
//   for the browser worker.
import {
  DefaultIntrinsics,
  newQuickJSAsyncWASMModuleFromVariant,
  type QuickJSAsyncContext,
  type QuickJSAsyncRuntime,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';
import { PRELUDE } from './prelude';
import { topLevelToVar } from './text';

export interface HandleMeta {
  id: string;
  kind: 'hits' | 'spans' | 'items' | 'text';
  length: number;
  preview: unknown[];
}

export type HostReply =
  | { ok: true; value?: unknown; handle?: HandleMeta; submitted?: boolean }
  | { ok: false; error: string };

/** The single capability the guest has: call a named host primitive with JSON args. */
export type HostFn = (name: string, args: unknown[]) => Promise<HostReply>;

export interface VmOptions {
  /** Default 128 MB. */
  memoryBytes?: number;
  /** Default 256 KB. */
  stackBytes?: number;
  /** CPU deadline per cell (host waits excluded). Default 2000 ms. */
  cpuMs?: number;
  /** Seed for Math.random. */
  seed?: number;
  /** Extra globals (JSON values), e.g. `context` for child agents. */
  globals?: Record<string, unknown>;
}

export type CellErrorKind = 'syntax' | 'runtime' | 'interrupted' | 'memory' | 'crash';

export interface CellResult {
  ok: boolean;
  /** Captured console.log/print output. */
  stdout: string;
  stdoutClipped: boolean;
  /** Formatted value of the last expression (undefined values omitted). */
  value?: string;
  error?: string;
  errorKind?: CellErrorKind;
  /** Wall time of the cell, and compute time (wall minus host waits). */
  ms: number;
  cpuMs: number;
  hostMs: number;
  submitted: boolean;
  /** Global names that did not exist before the cell. */
  newVars: string[];
}

export interface RlmVm {
  compile(code: string): Promise<{ ok: true } | { ok: false; error: string }>;
  run(code: string): Promise<CellResult>;
  vars(): Promise<string[]>;
  dispose(): void;
  /** True after a host-level crash; the VM must be replaced (variables are lost). */
  readonly broken: boolean;
}

export type VmFactory = (host: HostFn, opts?: VmOptions) => Promise<RlmVm>;

export const VM_DEFAULTS = { memoryBytes: 128 * 1024 * 1024, stackBytes: 256 * 1024, cpuMs: 2_000 } as const;

const now = () => (globalThis.performance ? globalThis.performance.now() : Date.now());

function errorText(dumped: unknown): { name: string; message: string } {
  if (dumped && typeof dumped === 'object') {
    const d = dumped as { name?: string; message?: string };
    return { name: d.name ?? 'Error', message: d.message ?? String(dumped) };
  }
  return { name: 'Error', message: String(dumped) };
}

function classify(name: string, message: string): CellErrorKind {
  if (name === 'SyntaxError') return 'syntax';
  if (/interrupted/i.test(message)) return 'interrupted';
  if (/out of memory/i.test(message)) return 'memory';
  return 'runtime';
}

/** Create an in-process QuickJS VM. */
export const createQuickJsVm: VmFactory = async (host, opts = {}) => {
  const variant = (await import('@jitl/quickjs-wasmfile-release-asyncify')).default;
  const mod = await newQuickJSAsyncWASMModuleFromVariant(variant);
  const rt: QuickJSAsyncRuntime = mod.newRuntime();
  const memoryBytes = opts.memoryBytes ?? VM_DEFAULTS.memoryBytes;
  const cpuMs = opts.cpuMs ?? VM_DEFAULTS.cpuMs;
  rt.setMemoryLimit(memoryBytes);
  rt.setMaxStackSize(opts.stackBytes ?? VM_DEFAULTS.stackBytes);
  const ctx: QuickJSAsyncContext = rt.newContext({ intrinsics: { ...DefaultIntrinsics, Date: false } });

  // CPU deadline: compute time only. hostMs accumulates while the guest waits on the host.
  let cellStart = 0;
  let hostMs = 0;
  let inHost = false;
  let limitMs = Infinity;
  rt.setInterruptHandler(() => !inHost && now() - cellStart - hostMs > limitMs);

  let submitted = false;
  const bridge = ctx.newAsyncifiedFunction('__rlm_host', async (nameH, argsH) => {
    const name = ctx.getString(nameH);
    let args: unknown[] = [];
    try {
      const parsed = JSON.parse(ctx.getString(argsH)) as unknown;
      args = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return ctx.newString(JSON.stringify({ ok: false, error: 'arguments must be JSON values' }));
    }
    const t = now();
    inHost = true;
    let reply: HostReply;
    try {
      reply = await host(name, args);
    } catch (e) {
      reply = { ok: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      inHost = false;
      hostMs += now() - t;
    }
    if (reply.ok && reply.submitted) submitted = true;
    let json: string;
    try {
      json = JSON.stringify(reply);
    } catch {
      json = JSON.stringify({ ok: false, error: 'result is not serialisable' });
    }
    return ctx.newString(json);
  });
  ctx.setProp(ctx.global, '__rlm_host', bridge);
  bridge.dispose();
  const seedH = ctx.newNumber((opts.seed ?? 1) >>> 0);
  ctx.setProp(ctx.global, '__rlm_seed', seedH);
  seedH.dispose();

  const evalSync = (code: string, file: string) => {
    const r = ctx.evalCode(code, file);
    if (r.error) {
      const e = errorText(ctx.dump(r.error));
      r.error.dispose();
      throw new Error(`VM setup failed: ${e.name}: ${e.message}`);
    }
    r.value.dispose();
  };
  evalSync(PRELUDE, 'prelude.js');
  for (const [k, v] of Object.entries(opts.globals ?? {})) {
    evalSync(`var ${k} = JSON.parse(${JSON.stringify(JSON.stringify(v))});`, 'globals.js');
  }

  const callInternal = (name: string, arg?: QuickJSHandle): string => {
    const fn = ctx.getProp(ctx.global, name);
    try {
      const r = arg ? ctx.callFunction(fn, ctx.undefined, arg) : ctx.callFunction(fn, ctx.undefined);
      if (r.error) {
        const e = errorText(ctx.dump(r.error));
        r.error.dispose();
        return `[${e.name}: ${e.message}]`;
      }
      const s = ctx.typeof(r.value) === 'string' ? ctx.getString(r.value) : String(ctx.dump(r.value));
      r.value.dispose();
      return s;
    } finally {
      fn.dispose();
    }
  };

  const userVars = (): string[] => {
    try {
      return JSON.parse(callInternal('__rlm_vars')) as string[];
    } catch {
      return [];
    }
  };

  let broken = false;
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T,>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn, fn);
    queue = p.catch(() => undefined);
    return p;
  };

  const vm: RlmVm = {
    get broken() {
      return broken;
    },
    compile: (code) =>
      serial(async () => {
        limitMs = Infinity;
        const r = ctx.evalCode(topLevelToVar(code), 'cell.js', { compileOnly: true });
        if (r.error) {
          const e = errorText(ctx.dump(r.error));
          r.error.dispose();
          return { ok: false as const, error: `${e.name}: ${e.message}` };
        }
        r.value.dispose();
        return { ok: true as const };
      }),
    run: (code) =>
      serial(async () => {
        const before = new Set(userVars());
        callInternal('__rlm_begin');
        submitted = false;
        hostMs = 0;
        limitMs = cpuMs;
        cellStart = now();
        let value: string | undefined;
        let error: string | undefined;
        let errorKind: CellErrorKind | undefined;
        try {
          const r = await ctx.evalCodeAsync(topLevelToVar(code), 'cell.js');
          limitMs = Infinity;
          if (r.error) {
            const dumped = ctx.dump(r.error);
            r.error.dispose();
            if (!(submitted && dumped && typeof dumped === 'object' && (dumped as { __rlm_submit?: boolean }).__rlm_submit)) {
              const e = errorText(dumped);
              errorKind = classify(e.name, e.message);
              error =
                errorKind === 'interrupted'
                  ? `Interrupted: the cell used more than ${cpuMs} ms of CPU. Variables assigned before the interruption are kept; process less data per cell.`
                  : errorKind === 'memory'
                    ? `Out of memory: the VM is limited to ${Math.round(memoryBytes / 1048576)} MB. Keep fewer or smaller values.`
                    : `${e.name}: ${e.message}`;
            }
          } else {
            if (ctx.typeof(r.value) !== 'undefined') value = callInternal('__rlm_fmt', r.value);
            r.value.dispose();
          }
        } catch (e) {
          // Host-level failure (e.g. the WASM stack overflowed): the VM is unusable.
          limitMs = Infinity;
          broken = true;
          errorKind = 'crash';
          error = `The sandbox crashed (${e instanceof Error ? e.message : String(e)}). It was restarted; variables from earlier cells are gone.`;
        }
        const ms = now() - cellStart;
        let stdout = '';
        let stdoutClipped = false;
        if (!broken) {
          try {
            const taken = JSON.parse(callInternal('__rlm_take')) as { out: string; clipped: boolean };
            stdout = taken.out;
            stdoutClipped = taken.clipped;
          } catch {
            /* ignore */
          }
        }
        const after = broken ? [] : userVars();
        return {
          ok: !error,
          stdout,
          stdoutClipped,
          ...(value !== undefined ? { value } : {}),
          ...(error ? { error, errorKind } : {}),
          ms,
          cpuMs: Math.max(0, ms - hostMs),
          hostMs,
          submitted,
          newVars: after.filter((k) => !before.has(k)),
        };
      }),
    vars: () => serial(async () => userVars()),
    dispose: () => {
      try {
        ctx.dispose();
        rt.dispose();
      } catch {
        /* already gone */
      }
    },
  };
  return vm;
};
