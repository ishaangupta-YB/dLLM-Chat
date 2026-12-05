// Live: the whole KB agent (runKbAgent, real QuickJS, real ingestion and
// KbService) against real Mercury, on the smoke corpus. The gateway calls the
// provider layer directly (what /api/kb/step and /api/kb/call do on the
// server), so no Next server is needed. Opt-in and small.
//
//   KB_LIVE=1 NODE_USE_ENV_PROXY=1 INCEPTION_API_KEY=... \
//     npx vitest run --config tests/live/vitest.live.config.ts kb-agent
//   KB_LIVE_ONLY=smoke-01,smoke-03  KB_LIVE_MODEL=mercury-3  KB_LIVE_EFFORT=low
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { KbAgentEvent, KbCallRequest, KbCallResponse, ModelGateway } from '@/lib/kb/contracts';
import type { ReasoningEffort } from '@/lib/types';

vi.mock('server-only', () => ({}));

const LIVE = process.env.KB_LIVE === '1';
const MODEL = process.env.KB_LIVE_MODEL ?? 'mercury-3';
const EFFORT = (process.env.KB_LIVE_EFFORT ?? 'low') as ReasoningEffort;
const SET = path.resolve(__dirname, '../eval/sets/smoke.json');

interface SmokeSet {
  docs: { name: string; mime: string; path: string }[];
  items: { id: string; question: string; answers: string[] }[];
}

async function liveGateway(counts: { step: number; llm: number; decide: number }): Promise<ModelGateway> {
  const { streamModelStep, completeChat, completeJson } = await import('@/lib/ai/model-client');
  const { getDecisionProvider } = await import('@/lib/ai/decision');
  return {
    async step(req, onEvent, signal) {
      counts.step++;
      const offered = new Set((req.tools ?? []).map((t) => t.function.name));
      const r = await streamModelStep({
        provider: req.provider,
        model: req.model,
        effort: req.effort,
        messages: req.messages,
        tools: req.tools?.length ? req.tools : undefined,
        toolChoice: req.tools?.length ? req.toolChoice : undefined,
        diffusing: req.diffusing,
        maxCompletionTokens: req.maxCompletionTokens,
        signal,
        onDelta: (d) => {
          if (d.type === 'text') onEvent({ t: 'text', v: d.v });
          else if (d.type === 'frame') onEvent({ t: 'frame', v: d.v, p: d.p });
        },
      });
      return {
        text: r.text,
        toolCalls: r.toolCalls.filter((c) => c.name && offered.has(c.name)).map((c) => ({ id: c.id, name: c.name, args: c.args || '{}' })),
        usage: r.usage,
        finishReason: r.finishReason,
      };
    },
    async llm(req: Extract<KbCallRequest, { kind: 'llm' }>, signal) {
      counts.llm++;
      const results = await Promise.all(
        req.items.map(async (it) => {
          const base = {
            provider: req.provider,
            model: req.model,
            effort: req.effort ?? 'instant',
            messages: [...(it.system ? [{ role: 'system' as const, content: it.system }] : []), { role: 'user' as const, content: it.prompt }],
            maxCompletionTokens: it.maxCompletionTokens ?? 4096,
            signal,
          };
          try {
            if (it.schema) {
              const r = await completeJson(base, { schema: it.schema, name: 'result' });
              return { id: it.id, ok: true, text: r.text, json: r.json, usage: r.usage };
            }
            const r = await completeChat(base);
            return { id: it.id, ok: true, text: r.text, usage: r.usage };
          } catch (e) {
            return { id: it.id, ok: false, error: (e as Error).message };
          }
        }),
      );
      return { kind: 'llm', results, provider: req.provider ?? 'mercury', model: req.model ?? MODEL } as Extract<KbCallResponse, { kind: 'llm' }>;
    },
    async decide(req, signal) {
      counts.decide++;
      const r = await getDecisionProvider(req.provider).ask({ state: req.state, questions: req.questions, signal });
      return { kind: 'decide', engine: r.engine, answers: r.answers, ...(r.usage ? { usage: r.usage } : {}), ms: r.ms };
    },
  };
}

describe.skipIf(!LIVE)('KB agent live (Mercury, smoke corpus)', () => {
  it('answers smoke questions with verified citations', async () => {
    const { createMemoryStore } = await import('@/lib/kb/store');
    const { ingestFile } = await import('@/lib/kb/ingest/pipeline');
    const { createKbService } = await import('@/lib/kb/service/kb-service');
    const { runKbAgent } = await import('@/lib/kb/agent/run');
    const { createQuickJsVm } = await import('@/lib/kb/rlm/vm');

    const set = JSON.parse(readFileSync(SET, 'utf8')) as SmokeSet;
    const store = createMemoryStore();
    const now = Date.now();
    await store.putCollection({ id: 'smoke', name: 'smoke', createdAt: now, updatedAt: now, egressMode: 'snippets' });
    for (const d of set.docs) {
      const bytes = new TextEncoder().encode(readFileSync(path.resolve(path.dirname(SET), d.path), 'utf8'));
      const rec = await ingestFile(store, { name: d.name, mime: d.mime, bytes: bytes.buffer as ArrayBuffer }, 'smoke', {});
      expect(rec.status).toBe('ready');
    }
    const service = createKbService(store);
    await service.setScope(['smoke']);

    const only = process.env.KB_LIVE_ONLY?.split(',').filter(Boolean);
    const items = set.items.filter((it) => (only ? only.includes(it.id) : true)).slice(0, only ? undefined : 3);
    const rows: string[] = [];
    let correct = 0;
    for (const item of items) {
      const counts = { step: 0, llm: 0, decide: 0 };
      const gateway = await liveGateway(counts);
      const events: KbAgentEvent[] = [];
      const t0 = Date.now();
      const view = await runKbAgent({
        runId: `live-${item.id}-${t0}`,
        chatId: `live-${item.id}`,
        question: item.question,
        collectionIds: ['smoke'],
        provider: 'mercury',
        model: MODEL,
        effort: EFFORT,
        profile: 'lookup',
        egressMode: 'snippets',
        service,
        gateway,
        signal: new AbortController().signal,
        vmFactory: createQuickJsVm,
        gateTimeoutScale: Number(process.env.KB_LIVE_GATE_SCALE ?? 3),
        emit: (e) => events.push(e),
      });
      const ms = Date.now() - t0;
      const answer = (events.findLast((e) => e.t === 'answer') as Extract<KbAgentEvent, { t: 'answer' }> | undefined)?.text ?? '';
      const ok = item.answers.some((a) => answer.toLowerCase().includes(a.toLowerCase()));
      if (ok) correct++;
      const cells = events.filter((e): e is Extract<KbAgentEvent, { t: 'cell' }> => e.t === 'cell' && e.status !== 'running');
      const syntax = cells.filter((c) => c.error && /SyntaxError/.test(c.error)).length;
      const gates = events.filter((e): e is Extract<KbAgentEvent, { t: 'decision' }> => e.t === 'decision').map((d) => `${d.gate}:${d.engine}${d.reason?.includes('fallback') ? '*' : ''}`);
      rows.push(
        [
          `${item.id} ${ok ? 'CORRECT' : 'WRONG'} ${view.status}/${view.stoppedBy} ${(ms / 1000).toFixed(1)}s`,
          `  turns=${view.usage?.turns ?? '?'} steps=${counts.step} llm=${counts.llm} decide=${counts.decide} syntaxErrors=${syntax} cites=${view.citations.length} verdicts=${view.citations.map((c) => c.verdict).join(',')}`,
          `  gates=${gates.join(' ')}`,
          `  answer=${JSON.stringify(answer.slice(0, 300))}`,
          ...(process.env.KB_LIVE_CODE ? cells.map((c) => `  cell t${c.turn}: ${JSON.stringify(c.code.slice(0, 400))}${c.error ? ` ERROR ${c.error.slice(0, 160)}` : ''}`) : []),
        ].join('\n'),
      );
    }
    console.log(`\n[kb-agent live] ${MODEL}/${EFFORT}: ${correct}/${items.length} correct\n${rows.join('\n')}`);
    expect(correct).toBeGreaterThan(0);
  });
});
