// Shared fixtures for the WS-D agent tests: a real in-memory library
// (WS-B store + ingestion, WS-C KbService, BM25 only) and a scripted model
// gateway that replays canned replies and records every request.
import { ingestFile } from '@/lib/kb/ingest/pipeline';
import { createKbService, type LocalKbService } from '@/lib/kb/service/kb-service';
import { createMemoryStore } from '@/lib/kb/store';
import type { KbAgentEvent, KbCallRequest, KbCallResponse, KbRunView, KbStepRequest, ModelGateway } from '@/lib/kb/contracts';
import { runKbAgent, type KbRunInput } from '@/lib/kb/agent/run';
import { createQuickJsVm } from '@/lib/kb/rlm/vm';

export const COLLECTION = 'test';

export const CORPUS = {
  'handbook.md': `# Employee Handbook

## Leave

Full-time employees receive 27 days of paid annual leave per calendar year. Part-time employees receive leave pro rata.

Unused leave of up to 5 days may be carried over to the next year.

## Expenses

Expense claims must be submitted within 30 days with receipts. Contact the finance desk at finance@example.com for questions.
`,
  'product-spec.md': `# Atlas-7 Specification

The Atlas-7 is an autonomous warehouse robot.

| Property | Value |
| --- | --- |
| Payload | 1,450 kg |
| Charge time | 95 minutes from 10% to 90% |
| Top speed | 2.2 m/s |

The Atlas-7 ships with fleet software licensed per robot.
`,
  'notes.txt': `Rotterdam pilot meeting notes

The pilot covers 12 robots. The go-live is planned for 3 November 2026 after a two-week acceptance test.
Owner: Dana Smit, phone +31 6 1234 5678.
`,
};

export interface TestKb {
  service: LocalKbService;
  docIds: Record<string, string>;
  texts: Record<string, string>;
}

export async function makeKb(corpus: Record<string, string> = CORPUS): Promise<TestKb> {
  const store = createMemoryStore();
  const now = Date.now();
  await store.putCollection({ id: COLLECTION, name: 'Test', createdAt: now, updatedAt: now, egressMode: 'snippets' });
  const docIds: Record<string, string> = {};
  const texts: Record<string, string> = {};
  for (const [name, text] of Object.entries(corpus)) {
    const mime = name.endsWith('.md') ? 'text/markdown' : name.endsWith('.html') ? 'text/html' : 'text/plain';
    const bytes = new TextEncoder().encode(text);
    const rec = await ingestFile(store, { name, mime, bytes: bytes.buffer as ArrayBuffer }, COLLECTION, {});
    if (rec.status !== 'ready') throw new Error(`ingest failed for ${name}: ${rec.error ?? rec.status}`);
    docIds[name] = rec.id;
    texts[name] = (await store.getCanon(rec.id))?.text ?? '';
  }
  const service = createKbService(store);
  await service.setScope([COLLECTION]);
  return { service, docIds, texts };
}

export type StepReply = string | { text?: string; toolCalls?: { id: string; name: string; args: string }[] };
export type StepScript = StepReply | ((req: KbStepRequest, i: number) => StepReply | Promise<StepReply>);

export interface ScriptOptions {
  /** Root/sub-agent step replies in order. */
  steps: StepScript[];
  /** Sub-model answers (llm/llm_map); default "NOT FOUND". Gate items (id G…) go to `gate`. */
  llm?: (item: { id: string; system?: string; prompt: string; schema?: unknown }) => string | Promise<string>;
  /** Chat-JSON gate answers; default: fail (gates fall back to local rules). */
  gate?: (item: { id: string; prompt: string }) => string | Promise<string>;
  /** Decide endpoint; default: throws (local fallback). */
  decide?: (req: Extract<KbCallRequest, { kind: 'decide' }>, signal?: AbortSignal) => Promise<Extract<KbCallResponse, { kind: 'decide' }>>;
}

export interface ScriptedGateway extends ModelGateway {
  steps: KbStepRequest[];
  llmCalls: Extract<KbCallRequest, { kind: 'llm' }>[];
  decideCalls: Extract<KbCallRequest, { kind: 'decide' }>[];
  readonly total: number;
}

const usage = { promptTokens: 100, completionTokens: 50 };

export function scriptedGateway(o: ScriptOptions): ScriptedGateway {
  const steps: KbStepRequest[] = [];
  const llmCalls: Extract<KbCallRequest, { kind: 'llm' }>[] = [];
  const decideCalls: Extract<KbCallRequest, { kind: 'decide' }>[] = [];
  let i = 0;
  return {
    steps,
    llmCalls,
    decideCalls,
    get total() {
      return steps.length + llmCalls.length + decideCalls.length;
    },
    async step(req, onEvent) {
      steps.push(structuredClone(req));
      const s = o.steps[i];
      const n = i++;
      if (s === undefined) throw new Error('script exhausted');
      const r = typeof s === 'function' ? await s(req, n) : s;
      const reply = typeof r === 'string' ? { text: r } : r;
      const text = reply.text ?? '';
      if (text) onEvent({ t: 'text', v: text });
      onEvent({ t: 'finish', reason: 'stop', provider: 'mercury', model: req.model });
      return { text, toolCalls: reply.toolCalls ?? [], usage, finishReason: 'stop' };
    },
    async llm(req) {
      llmCalls.push(structuredClone(req));
      const results = await Promise.all(
        req.items.map(async (it) => {
          try {
            const isGate = /^G\d+:/.test(it.id);
            if (isGate && !o.gate) return { id: it.id, ok: false, error: 'gate model unavailable' };
            const text = isGate ? await o.gate!(it) : o.llm ? await o.llm(it) : 'NOT FOUND';
            let json: unknown;
            if (it.schema) {
              try {
                json = JSON.parse(text);
              } catch {
                /* left to the caller */
              }
            }
            return { id: it.id, ok: true, text, ...(json !== undefined ? { json } : {}), usage };
          } catch (e) {
            return { id: it.id, ok: false, error: (e as Error).message };
          }
        }),
      );
      return { kind: 'llm', results, provider: 'mercury', model: req.model ?? 'mercury-3' };
    },
    async decide(req, signal) {
      decideCalls.push(structuredClone(req));
      if (!o.decide) throw new Error('decide unavailable');
      return o.decide(req, signal);
    },
  };
}

/** The last user message of a step request (the observation the model saw). */
export function lastUser(req: KbStepRequest): string {
  for (let k = req.messages.length - 1; k >= 0; k--) {
    const m = req.messages[k];
    if (m.role === 'user' || m.role === 'tool') return typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
  }
  return '';
}

export function js(code: string, note = 'Next step.'): string {
  return `${note}\n\`\`\`js\n${code}\n\`\`\``;
}

export interface RunResult {
  view: KbRunView;
  events: KbAgentEvent[];
  answer: string;
}

export async function runAgent(kb: TestKb, gateway: ModelGateway, extra: Partial<KbRunInput> = {}): Promise<RunResult> {
  const events: KbAgentEvent[] = [];
  const ctrl = new AbortController();
  const { emit: userEmit, ...rest } = extra;
  const view = await runKbAgent({
    runId: 'run-1',
    chatId: 'chat-1',
    question: 'How many days of paid annual leave do full-time employees get?',
    collectionIds: [COLLECTION],
    model: 'mercury-3',
    effort: 'low',
    profile: 'lookup',
    egressMode: 'snippets',
    service: kb.service,
    gateway,
    signal: ctrl.signal,
    vmFactory: createQuickJsVm,
    ...rest,
    emit: (e) => {
      events.push(e);
      userEmit?.(e);
    },
  });
  const ans = events.findLast((e) => e.t === 'answer') as Extract<KbAgentEvent, { t: 'answer' }> | undefined;
  return { view, events, answer: ans?.text ?? '' };
}

export const LEAVE_FIND = js(`const hits = kb.grep("annual leave", {limit: 5});
hits.forEach(h => print(h.docName, h.start, h.text.slice(0, 160)));`, "I'll search for annual leave.");

export const LEAVE_SUBMIT = js(`const c = cite(hits[0], {quote: "Full-time employees receive 27 days of paid annual leave per calendar year"});
submit({answer: "Full-time employees get 27 days of paid annual leave per calendar year " + c + ".", citations: [c], status: "ok", unanswered: []});`, 'The hit states it.');
