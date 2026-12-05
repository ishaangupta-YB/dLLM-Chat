// RLM VM worker: hosts one QuickJS VM per worker (one per agent). The host
// bridge is a Comlink proxy back to the agent thread, where primitives run.
// Serve this script with its own CSP header (default-src 'none';
// script-src 'self' 'wasm-unsafe-eval'): workers do not inherit the page CSP.
import * as Comlink from 'comlink';
import { createQuickJsVm, type CellResult, type HostFn, type RlmVm, type VmOptions } from './vm';

let vm: RlmVm | null = null;

const api = {
  async create(opts: VmOptions, host: HostFn): Promise<void> {
    vm?.dispose();
    vm = await createQuickJsVm((name, args) => host(name, args), opts);
  },
  compile(code: string): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!vm) throw new Error('VM not created');
    return vm.compile(code);
  },
  run(code: string): Promise<CellResult> {
    if (!vm) throw new Error('VM not created');
    return vm.run(code);
  },
  vars(): Promise<string[]> {
    return vm ? vm.vars() : Promise.resolve([]);
  },
  broken(): boolean {
    return vm?.broken ?? true;
  },
  dispose(): void {
    vm?.dispose();
    vm = null;
  },
};

export type VmWorkerApi = typeof api;

Comlink.expose(api);
