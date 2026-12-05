// Step cache: results of external calls (model steps, sub-LLM calls,
// decisions, approvals) keyed by a deterministic stepId. Backed by the run
// log (lib/kb/agent/run-log.ts) so a resumed run replays without re-issuing
// any call whose result was recorded.

export interface StepCache {
  get<T = unknown>(stepId: string): Promise<T | undefined>;
  put(stepId: string, value: unknown): Promise<void>;
}

export class MemoryStepCache implements StepCache {
  readonly map = new Map<string, unknown>();
  hits = 0;
  async get<T>(stepId: string): Promise<T | undefined> {
    if (!this.map.has(stepId)) return undefined;
    this.hits++;
    return structuredClone(this.map.get(stepId)) as T;
  }
  async put(stepId: string, value: unknown): Promise<void> {
    this.map.set(stepId, structuredClone(value));
  }
}

/** Memory layer in front of a persistent cache. */
export function layeredCache(persistent?: StepCache): StepCache & { hits: number } {
  const mem = new MemoryStepCache();
  return {
    get hits() {
      return mem.hits;
    },
    async get<T>(stepId: string) {
      const v = await mem.get<T>(stepId);
      if (v !== undefined) return v;
      const p = persistent ? await persistent.get<T>(stepId) : undefined;
      if (p !== undefined) {
        mem.hits++;
        await mem.put(stepId, p);
      }
      return p;
    },
    async put(stepId: string, value: unknown) {
      await mem.put(stepId, value);
      await persistent?.put(stepId, value);
    },
  };
}
