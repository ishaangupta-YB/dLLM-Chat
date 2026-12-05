// Live smoke test of the provider layer against every configured provider.
// Small calls only (instant/low effort, few tokens): costs well under a cent.
// Providers without credentials are skipped, so this exits 0 in CI.
//
// Run (vite-node resolves the @/ alias from vitest.config.ts):
//   npx vite-node -c vitest.config.ts scripts/live-provider-check.ts
// Behind an HTTPS proxy add NODE_USE_ENV_PROXY=1 (Node's fetch ignores HTTPS_PROXY otherwise).
// Env: INCEPTION_API_KEY (Mercury), CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN
// (or CLOUDFLARE_BASE_URL). Keys are never printed.
import { createRequire } from 'node:module';
import type { DecisionRequest, ModelDelta, ProviderId, WireTool } from '@/lib/ai/types';

// The provider modules import 'server-only', which throws outside a React
// server bundle. Seed Node's module cache with an empty module first, then
// load them dynamically.
const require = createRequire(import.meta.url);
const serverOnly = require.resolve('server-only');
require.cache[serverOnly] = { id: serverOnly, filename: serverOnly, loaded: true, exports: {} } as NodeJS.Module;
const { completeJson, streamModelStep } = await import('@/lib/ai/model-client');
const { ChatJsonAdapter, DecideAdapter } = await import('@/lib/ai/decision');
const { defaultModelFor, providerConfigured } = await import('@/lib/ai/config');
type DecideAdapter = InstanceType<typeof DecideAdapter>;

type Check = { provider: ProviderId; name: string; ok: boolean; ms: number; detail: string };
const results: Check[] = [];

async function check(provider: ProviderId, name: string, fn: () => Promise<string>): Promise<void> {
  const t = Date.now();
  try {
    const detail = await fn();
    results.push({ provider, name, ok: true, ms: Date.now() - t, detail });
  } catch (err) {
    const e = err as { message?: string; status?: number; code?: string };
    results.push({ provider, name, ok: false, ms: Date.now() - t, detail: `${e.code ?? ''} ${e.status ?? ''} ${String(e.message ?? err).slice(0, 200)}`.trim() });
  }
  const r = results[results.length - 1];
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${provider.padEnd(10)} ${name.padEnd(22)} ${String(r.ms).padStart(6)} ms  ${r.detail}`);
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

const WEATHER: WireTool = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Current weather for a city.',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false },
  },
};

const DECISION_REQ: DecisionRequest = {
  state: 'Invoice 42: Jane Roe paid $120 on 3 March 2026. 😀 She asks for a refund of the duplicate charge.',
  questions: [
    { id: 'billing', type: 'noul', question: 'Is this request about billing?' },
    { id: 'team', type: 'choice', question: 'Which team should handle it?', options: ['Payments and refunds', 'Technical support'] },
    { id: 'urgency', type: 'score', question: 'How urgent is it?', levels: 5 },
    { id: 'amount', type: 'extract', question: 'How much did the customer pay?' },
  ],
};

function summarizeDecision(answers: Awaited<ReturnType<DecideAdapter['ask']>>['answers']): string {
  return answers
    .map((a) => {
      if (a.type === 'noul') return `${a.id}:p=${a.p.toFixed(2)}`;
      if (a.type === 'choice') return `${a.id}:${a.choice}(${a.p.toFixed(2)})`;
      if (a.type === 'score') return `${a.id}:${a.score.toFixed(2)}`;
      return `${a.id}:${JSON.stringify(a.spans.map((s) => s.text))}@${a.spans.map((s) => `${s.start}-${s.end}`).join(',')}`;
    })
    .join(' ');
}

function assertDecision(answers: Awaited<ReturnType<DecideAdapter['ask']>>['answers']): void {
  assert(answers.length === DECISION_REQ.questions.length, 'missing answers');
  const ext = answers.find((a) => a.type === 'extract');
  for (const s of ext?.type === 'extract' ? ext.spans : []) {
    assert(DECISION_REQ.state.slice(s.start, s.end) === s.text, `span ${s.start}-${s.end} does not match its text`);
  }
}

async function runProvider(provider: ProviderId): Promise<void> {
  const model = defaultModelFor(provider, 'chat');
  const base = { provider, model, failover: false as const, effort: 'instant' as const };

  await check(provider, 'chat stream', async () => {
    let deltas = 0;
    const r = await streamModelStep({
      ...base,
      maxCompletionTokens: 1_024,
      messages: [{ role: 'user', content: 'Reply with exactly: pong' }],
      onDelta: (d: ModelDelta) => void (d.type === 'text' && deltas++),
    });
    assert(/pong/i.test(r.text), `unexpected text ${JSON.stringify(r.text.slice(0, 80))}`);
    return `${deltas} deltas, finish=${r.finishReason}, usage in/out ${r.usage.promptTokens}/${r.usage.completionTokens}`;
  });

  if (provider === 'mercury') {
    await check(provider, 'diffusion frames', async () => {
      const frames: { v: string; p: number }[] = [];
      const r = await streamModelStep({
        ...base,
        diffusing: true,
        maxCompletionTokens: 1_024,
        messages: [{ role: 'user', content: 'Write one sentence about the sea.' }],
        onDelta: (d) => void (d.type === 'frame' && frames.push(d)),
      });
      assert(frames.length > 0, 'no frames');
      assert(r.text === frames[frames.length - 1].v, 'final text is not the last frame');
      return `${frames.length} frames, last p=${frames[frames.length - 1].p}`;
    });
  }

  await check(provider, 'tool call', async () => {
    const r = await streamModelStep({
      ...base,
      maxCompletionTokens: 1_024,
      tools: [WEATHER],
      toolChoice: 'required',
      messages: [{ role: 'user', content: 'What is the weather in Paris and in Rome? Use the tool for each city.' }],
    });
    assert(r.toolCalls.length > 0, 'no tool calls');
    for (const c of r.toolCalls) JSON.parse(c.args);
    return `${r.toolCalls.length} call(s): ${r.toolCalls.map((c) => `${c.name}${c.args}`).join(' ')} finish=${r.finishReason}`;
  });

  await check(provider, 'json_schema', async () => {
    const r = await completeJson<{ city: string; country: string }>(
      { ...base, maxCompletionTokens: 1_024, messages: [{ role: 'user', content: 'Give the capital of Italy and its country as JSON.' }] },
      {
        name: 'capital',
        schema: { type: 'object', properties: { city: { type: 'string' }, country: { type: 'string' } }, required: ['city', 'country'], additionalProperties: false },
      },
    );
    assert(/rome|roma/i.test(r.json.city), `unexpected ${JSON.stringify(r.json)}`);
    return JSON.stringify(r.json);
  });

  if (provider === 'mercury') {
    await check(provider, 'decide (4 types)', async () => {
      // Generous timeout: a cold Decide took ~60 s in testing.
      const r = await new DecideAdapter({ headersTimeoutMs: 90_000 }).ask(DECISION_REQ);
      assertDecision(r.answers);
      return summarizeDecision(r.answers);
    });
  }

  await check(provider, 'chat-json decisions', async () => {
    const r = await new ChatJsonAdapter({ provider }).ask(DECISION_REQ);
    assertDecision(r.answers);
    return summarizeDecision(r.answers);
  });
}

async function main() {
  const providers: ProviderId[] = ['mercury', 'cloudflare'];
  let ran = 0;
  for (const p of providers) {
    if (!providerConfigured(p)) {
      console.log(`SKIP  ${p.padEnd(10)} (no credentials)`);
      continue;
    }
    ran++;
    await runProvider(p);
  }
  if (!ran) console.log('No provider is configured; nothing to check.');
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
  process.exit(failed.length ? 1 : 0);
}

void main();
