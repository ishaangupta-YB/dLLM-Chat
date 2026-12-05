// Browser side of the RLM VM: one dedicated module worker per agent VM.
// Construction (Turbopack/webpack both recognise this pattern and emit the
// worker and the QuickJS .wasm as assets; the asyncify variant loads its wasm
// with `new URL('emscripten-module.wasm', import.meta.url)`):
//   new Worker(new URL('./vm.worker.ts', import.meta.url), { type: 'module' })
// worker.terminate() is the last-resort kill switch (abort, crash).
import * as Comlink from 'comlink';
import type { HostFn, RlmVm, VmFactory, VmOptions } from './vm';
import type { VmWorkerApi } from './vm.worker';

export const createWorkerVm: VmFactory = async (host: HostFn, opts: VmOptions = {}): Promise<RlmVm> => {
  const worker = new Worker(new URL('./vm.worker.ts', import.meta.url), { type: 'module', name: 'kb-rlm-vm' });
  const api = Comlink.wrap<VmWorkerApi>(worker);
  await api.create(opts, Comlink.proxy(host));
  let broken = false;
  let disposed = false;
  return {
    get broken() {
      return broken;
    },
    compile: (code) => api.compile(code),
    run: async (code) => {
      const r = await api.run(code);
      if (r.errorKind === 'crash') broken = true;
      return r;
    },
    vars: () => api.vars(),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      void api.dispose().catch(() => undefined);
      api[Comlink.releaseProxy]();
      worker.terminate();
    },
  };
};

/** Worker VM in browsers, in-process VM elsewhere (Node tests, workers without Worker). */
export async function defaultVmFactory(): Promise<VmFactory> {
  if (typeof window !== 'undefined' && typeof Worker !== 'undefined') return createWorkerVm;
  return (await import('./vm')).createQuickJsVm;
}
