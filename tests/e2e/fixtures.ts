import { expect, test as base, type Page } from '@playwright/test';

// Shared fixtures and helpers for the UI suites.
//
// - Every page's console errors and uncaught exceptions are collected and the
//   test fails if any occurred (hydration warnings included). Tests that
//   provoke an expected browser error (e.g. a stubbed HTTP 500 makes Chrome log
//   "Failed to load resource") whitelist it with `allowConsole(/regex/)`.
// - `seed()` writes localStorage before the app boots, only on the first load
//   of the tab, so reloads keep whatever the app persisted.
// - `installStreamStub()` replaces fetch('/api/chat') with a scripted, timed
//   NDJSON stream (page.route cannot stream progressively), honouring aborts.

export const STORAGE_KEY = 'dllm-chat:v2';

export const BASE_SETTINGS = {
  model: 'mercury-3',
  mode: 'streaming',
  reasoningEffort: 'instant',
  fimEnabled: true,
  voiceAutoSpeak: true,
} as const;

export type StubEvent =
  | { t: 'text'; v: string }
  | { t: 'frame'; v: string; p: number }
  | { t: 'finish'; reason: string | null }
  | { t: 'usage'; usage: { promptTokens: number; completionTokens: number; serverLatencyMs?: number } }
  | { t: 'warning'; message: string }
  | { t: 'error'; message: string };

export interface StubStep {
  /** ms to wait before emitting this event */
  delay?: number;
  event: StubEvent;
}

export interface StubResponse {
  steps?: StubStep[];
  /** HTTP status; non-2xx sends `errorBody` as JSON. */
  status?: number;
  errorBody?: unknown;
  /** keep the stream open after the last step (until aborted) */
  hang?: boolean;
}

type Fixtures = {
  allowConsole: (re: RegExp) => void;
  consoleGuard: void;
};

export const test = base.extend<Fixtures>({
  allowConsole: async ({}, provide, testInfo) => {
    const list: RegExp[] = [];
    (testInfo as unknown as { _allow: RegExp[] })._allow = list;
    await provide((re) => list.push(re));
  },
  consoleGuard: [
    async ({ context, allowConsole }, provide, testInfo) => {
      void allowConsole;
      const allow = (testInfo as unknown as { _allow: RegExp[] })._allow ?? [];
      const problems: string[] = [];
      const watch = (page: Page) => {
        page.on('console', (msg) => {
          if (msg.type() !== 'error' && !/hydrat/i.test(msg.text())) return;
          const text = msg.text();
          if (allow.some((re) => re.test(text))) return;
          problems.push(`console.${msg.type()}: ${text}`);
        });
        page.on('pageerror', (err) => {
          const text = `${err.name}: ${err.message}`;
          if (allow.some((re) => re.test(text))) return;
          problems.push(`pageerror: ${text}`);
        });
      };
      context.pages().forEach(watch);
      context.on('page', watch);
      await provide();
      expect(problems, 'console errors / page errors during the test').toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

/* ------------------------------------------------------------------ state */

export interface SeedMessage {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt?: number;
  pending?: boolean;
  error?: string;
  model?: string;
  mode?: string;
  durationMs?: number;
}

export interface SeedConversation {
  id: string;
  title: string;
  createdAt?: number;
  updatedAt?: number;
  pinned?: boolean;
  messages: SeedMessage[];
}

export function buildState(opts: {
  conversations?: SeedConversation[];
  activeId?: string | null;
  settings?: Partial<Record<keyof typeof BASE_SETTINGS, unknown>>;
}) {
  const t = Date.now();
  const conversations: Record<string, unknown> = {};
  (opts.conversations ?? []).forEach((c, ci) => {
    conversations[c.id] = {
      createdAt: t - 1000 * (ci + 1),
      updatedAt: t - 1000 * (ci + 1),
      ...c,
      messages: c.messages.map((m, i) => ({ id: `${c.id}-m${i}`, createdAt: t - 1000 + i, ...m })),
    };
  });
  return {
    state: {
      conversations,
      activeId: opts.activeId ?? null,
      settings: { ...BASE_SETTINGS, ...(opts.settings ?? {}) },
    },
    version: 1,
  };
}

/** Seed localStorage before the first load of this page (not on reloads). */
export async function seed(page: Page, state: unknown = buildState({})) {
  await page.addInitScript(
    ({ key, value }) => {
      try {
        if (!sessionStorage.getItem('__e2e_seeded')) {
          localStorage.setItem(key, value);
          sessionStorage.setItem('__e2e_seeded', '1');
        }
      } catch {
        /* ignore */
      }
    },
    { key: STORAGE_KEY, value: JSON.stringify(state) },
  );
}

export interface PersistedState {
  state: {
    conversations: Record<
      string,
      {
        id: string;
        title: string;
        pinned?: boolean;
        createdAt: number;
        updatedAt: number;
        messages: {
          id: string;
          role: string;
          content: string;
          pending?: boolean;
          error?: string;
          model?: string;
          mode?: string;
          finishReason?: string | null;
          durationMs?: number;
        }[];
      }
    >;
    activeId: string | null;
    settings: typeof BASE_SETTINGS & Record<string, unknown>;
  };
  version: number;
}

export async function readStore(page: Page): Promise<PersistedState | null> {
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, STORAGE_KEY);
}

export async function activeConversation(page: Page) {
  const s = await readStore(page);
  if (!s?.state.activeId) return null;
  return s.state.conversations[s.state.activeId] ?? null;
}

/* ------------------------------------------------------------------- app */

export async function openApp(page: Page, state?: unknown) {
  await seed(page, state ?? buildState({}));
  await page.goto('/');
  await waitForApp(page);
}

export async function waitForApp(page: Page) {
  await expect(page.locator('#composer-input')).toBeVisible();
  // The thread renders a skeleton until the store has hydrated from localStorage.
  await expect(page.locator('[data-slot="skeleton"]')).toHaveCount(0);
}

/** Open the composer's + menu (files, tools, agent, dictation, voice, FIM). */
export async function openComposerMenu(page: Page) {
  const menu = page.getByTestId('composer-plus-menu');
  if (!(await menu.isVisible())) await page.getByTestId('composer-plus').click();
  await expect(menu).toBeVisible();
  return menu;
}

/** Open a submenu of the + menu by its trigger id (composer-tools-trigger, composer-preset-trigger). */
export async function openComposerSubmenu(page: Page, triggerId: string, testId: string) {
  await openComposerMenu(page);
  await page.locator(`#${triggerId}`).click();
  const sub = page.getByTestId(testId);
  await expect(sub).toBeVisible();
  return sub;
}

export async function sendMessage(page: Page, text: string) {
  const input = page.locator('#composer-input');
  await input.fill(text);
  await input.press('Enter');
}

export const assistantMessages = (page: Page) => page.locator('.is-assistant');
export const userMessages = (page: Page) => page.locator('.is-user');
export const lastAssistant = (page: Page) => page.locator('.is-assistant').last();

export async function waitForIdle(page: Page, timeout = 60_000) {
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({ timeout });
}

/* ----------------------------------------------------------- chat stubbing */

/**
 * Replace window.fetch for /api/chat with a scripted response queue. Call
 * `queueChat(page, ...responses)` after load to enqueue responses (FIFO). When
 * the queue is empty the real network is used.
 */
export async function installStreamStub(page: Page) {
  await page.addInitScript(() => {
    type Step = { delay?: number; event: unknown };
    type Resp = { steps?: Step[]; status?: number; errorBody?: unknown; hang?: boolean };
    const w = window as unknown as { __chatQueue: Resp[]; __chatRequests: unknown[] };
    w.__chatQueue = [];
    w.__chatRequests = [];
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes('/api/chat') || w.__chatQueue.length === 0) return realFetch(input, init);
      const resp = w.__chatQueue.shift()!;
      try {
        w.__chatRequests.push(JSON.parse(String(init?.body ?? 'null')));
      } catch {
        w.__chatRequests.push(null);
      }
      const signal = init?.signal;
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (resp.status && (resp.status < 200 || resp.status >= 300)) {
        return new Response(JSON.stringify(resp.errorBody ?? {}), {
          status: resp.status,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const enc = new TextEncoder();
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const abort = () => {
            if (cancelled) return;
            cancelled = true;
            try {
              controller.error(new DOMException('Aborted', 'AbortError'));
            } catch {
              /* already closed */
            }
          };
          signal?.addEventListener('abort', abort);
          for (const step of resp.steps ?? []) {
            if (step.delay) await new Promise((r) => setTimeout(r, step.delay));
            if (cancelled) return;
            controller.enqueue(enc.encode(JSON.stringify(step.event) + '\n'));
          }
          if (resp.hang) return;
          if (!cancelled) controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
    };
  });
}

export async function queueChat(page: Page, ...responses: StubResponse[]) {
  await page.evaluate((list) => {
    (window as unknown as { __chatQueue: unknown[] }).__chatQueue.push(...list);
  }, responses);
}

export async function chatRequests(page: Page) {
  return page.evaluate(() => (window as unknown as { __chatRequests: unknown[] }).__chatRequests);
}

/** A simple text reply split into word chunks. */
export function textReply(text: string, opts: { delay?: number; chunk?: number; usage?: boolean } = {}): StubResponse {
  const parts: string[] = [];
  const size = opts.chunk ?? 12;
  for (let i = 0; i < text.length; i += size) parts.push(text.slice(i, i + size));
  const steps: StubStep[] = parts.map((v) => ({ delay: opts.delay ?? 0, event: { t: 'text', v } }));
  steps.push({ event: { t: 'finish', reason: 'stop' } });
  if (opts.usage !== false) {
    steps.push({
      event: { t: 'usage', usage: { promptTokens: 10, completionTokens: Math.ceil(text.length / 4), serverLatencyMs: 200 } },
    });
  }
  return { steps };
}

/* ------------------------------------------------------------- pacing */

// The server allows 40 chat requests/min per IP. Real-API tests call this
// before each request so the whole suite stays under the limit.
const realCalls: number[] = [];
export async function paceRealRequest(page: Page, perMinute = 25) {
  const now = Date.now();
  while (realCalls.length && now - realCalls[0] > 60_000) realCalls.shift();
  if (realCalls.length >= perMinute) {
    const wait = 60_000 - (now - realCalls[0]) + 250;
    await page.waitForTimeout(wait);
  }
  realCalls.push(Date.now());
}

/* --------------------------------------------------------- knowledge base */

/**
 * In-page stand-ins for the KB workers and agent (window.__kbTestClient /
 * window.__kbTestAgent, read by lib/kb/client.ts and lib/kb/agent/use-kb-agent.ts).
 * The fake client keeps collections, docs and canonical text in memory and
 * "ingests" text files with staged progress; the fake agent cites the first
 * occurrence of `quote` in the first ready document and streams `answer`
 * (which should contain the marker [c1]). For UI tests that must not depend on
 * the real workers or on the model gateway.
 */
export async function installKbFakes(page: Page, script: { quote: string; answer: string; stepDelay?: number; approval?: boolean }) {
  await page.addInitScript((cfg) => {
    type Rec = Record<string, unknown> & { id: string; collectionId: string; status: string };
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const cols = new Map<string, Record<string, unknown>>();
    const docs = new Map<string, Rec>();
    const canon = new Map<string, { docId: string; text: string; blocks: unknown[] }>();
    const store = {
      listCollections: async () => [...cols.values()],
      putCollection: async (c: { id: string }) => void cols.set(c.id, { ...c }),
      deleteCollection: async (id: string) => void cols.delete(id),
      listDocs: async (cid?: string) => [...docs.values()].filter((d) => !cid || d.collectionId === cid).map((d) => ({ ...d })),
      getDoc: async (id: string) => docs.get(id),
      putDoc: async (d: Rec) => void docs.set(d.id, d),
      deleteDoc: async (id: string) => {
        docs.delete(id);
        canon.delete(id);
      },
      findBySha: async () => undefined,
      putOriginal: async () => undefined,
      getOriginal: async () => undefined,
      putCanon: async () => undefined,
      getCanon: async (id: string) => canon.get(id),
      putSegment: async () => undefined,
      getSegment: async () => undefined,
      deleteSegment: async () => undefined,
    };
    const ingest = {
      ingest: async (files: { name: string; mime: string; bytes: ArrayBuffer }[], collectionId: string, onProgress?: (p: unknown) => void) => {
        const out: Rec[] = [];
        for (const f of files) {
          const id = `doc_${Math.random().toString(36).slice(2, 10)}`;
          const text = new TextDecoder().decode(f.bytes).normalize('NFC');
          const t = Date.now();
          const rec: Rec = { id, collectionId, name: f.name, mime: f.mime, format: 'markdown', bytes: f.bytes.byteLength, sha256: '', createdAt: t, updatedAt: t, status: 'parsing', chars: text.length, pipelineVersion: 1 };
          docs.set(id, rec);
          for (const status of ['parsing', 'indexing']) {
            rec.status = status;
            onProgress?.({ docId: id, name: f.name, status, done: 0, total: 1 });
            await sleep(250);
          }
          rec.status = 'ready';
          canon.set(id, { docId: id, text, blocks: [] });
          onProgress?.({ docId: id, name: f.name, status: 'ready', done: 1, total: 1 });
          out.push({ ...rec });
        }
        return out;
      },
      resume: async () => [],
      cancel: async () => undefined,
    };
    const service = {
      setScope: async () => undefined,
      list: async () => [...docs.values()].map((d) => ({ docId: d.id, name: d.name, mime: d.mime, format: d.format, chars: d.chars })),
      canon: async (id: string) => canon.get(id),
      refresh: async () => undefined,
      remove: async (id: string) => void canon.delete(id),
      stats: async () => ({ docs: docs.size, chars: 0, chunks: 0, embedded: 0, semanticReady: false }),
    };
    (window as unknown as { __kbTestClient: unknown }).__kbTestClient = { store, ingest, service };

    const d = cfg.stepDelay ?? 120;
    (window as unknown as { __kbTestAgent: unknown }).__kbTestAgent = {
      createHttpGateway: () => ({}),
      runKbAgent: async (o: {
        runId: string;
        question: string;
        emit: (e: unknown) => void;
        approve?: (r: unknown) => Promise<{ type: string }>;
        signal: AbortSignal;
      }) => {
        const budgets = { turns: 10, depth: 1, subcalls: 40, decisions: 16, egressChars: 120000, wallclockMs: 90000, subcallInputChars: 16000, cellCpuMs: 2000, cellMemoryBytes: 1, observationChars: 8000 };
        const emit = (e: unknown) => {
          if (o.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          o.emit(e);
        };
        const t0 = Date.now();
        emit({ t: 'run_start', runId: o.runId, question: o.question, budgets, provider: 'mercury', model: 'mercury-3', at: t0 });
        emit({ t: 'decision', id: 'g1', gate: 'G1', choice: 'search the documents', p: 0.82, engine: 'local', ms: 3 });
        emit({ t: 'state', state: 'explore' });
        emit({ t: 'span', id: 's1', label: 'Turn 1', kind: 'turn', depth: 0, status: 'running' });
        emit({ t: 'cell', id: 'c1', parentId: 's1', turn: 1, code: `const hits = kb.grep(${JSON.stringify(cfg.quote.slice(0, 20))});\nprint(hits.length);`, status: 'running' });
        await sleep(d);
        const doc = [...docs.values()].find((x) => x.status === 'ready');
        const text = doc ? canon.get(doc.id)?.text ?? '' : '';
        const start = text.indexOf(cfg.quote);
        emit({ t: 'primitive', id: 'p1', parentId: 's1', fn: 'grep', args: JSON.stringify([cfg.quote.slice(0, 20)]), status: 'done', summary: '1 hit', ms: 4 });
        emit({ t: 'cell', id: 'c1', parentId: 's1', turn: 1, code: `const hits = kb.grep(${JSON.stringify(cfg.quote.slice(0, 20))});\nprint(hits.length);`, stdout: '1', status: 'done', ms: 12 });
        emit({ t: 'span', id: 's1', label: 'Turn 1', kind: 'turn', depth: 0, status: 'done' });
        if (cfg.approval && o.approve) {
          const req = { id: 'ap1', kind: 'deep-scan', title: 'Read the whole document?', detail: 'A deep scan sends more text to the model.', estimate: { docs: 1, subcalls: 4, egressChars: 2400, seconds: 8 } };
          emit({ t: 'approval', request: req });
          const res = await o.approve(req);
          emit({ t: 'approval_resolved', response: res });
        }
        emit({ t: 'egress', chars: cfg.quote.length + 200, purpose: 'Answer step', docIds: doc ? [doc.id] : [], at: Date.now() });
        emit({ t: 'state', state: 'answer' });
        for (const w of cfg.answer.match(/\S+\s*/g) ?? []) {
          emit({ t: 'text', v: w });
          await sleep(15);
        }
        const citation = {
          n: 1,
          docId: doc?.id ?? 'missing',
          docName: (doc?.name as string) ?? 'missing',
          start,
          end: start + cfg.quote.length,
          quote: cfg.quote,
          quoteHash: '0',
          locator: { line: 1 },
          tier: 'exact',
          verdict: 'supported',
        };
        emit({ t: 'evidence', entry: { eid: 'e1', docId: citation.docId, start, end: citation.end, quote: cfg.quote, foundAtStep: 1, claim: 'The answer' } });
        const usage = { turns: 1, depth: 0, subcalls: 1, decisions: 1, egressChars: cfg.quote.length + 200, elapsedMs: Date.now() - t0, tokensIn: 1200, tokensOut: 80, costUsd: 0.0002 };
        emit({ t: 'budget', usage, budgets });
        emit({ t: 'answer', text: cfg.answer, citations: [citation], status: 'ok' });
        emit({ t: 'finish', status: 'ok', stoppedBy: 'done' });
        return undefined;
      },
    };
  }, script);
}
