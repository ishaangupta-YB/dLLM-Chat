import { describe, expect, it } from 'vitest';
import { KB_PERSIST_CAPS, capKbForPersist, sanitizeConversationKb, sanitizeKbView } from '@/lib/store/chat-store';
import { applyKbEvent, emptyRunView } from '@/lib/kb/agent/apply-event';
import type { KbRunView } from '@/lib/kb/contracts';
import type { Conversation } from '@/lib/types';

function bigView(): KbRunView {
  let v = emptyRunView('kbr_1', 'What is the fee?', 1000);
  v = applyKbEvent(v, { t: 'state', state: 'explore' });
  v = applyKbEvent(v, { t: 'cell', id: 'c1', turn: 1, code: 'x'.repeat(10_000), stdout: 'y'.repeat(5_000), status: 'running' });
  v = applyKbEvent(v, { t: 'primitive', id: 'p1', fn: 'grep', args: '"fee"', status: 'running' });
  v = applyKbEvent(v, { t: 'approval', request: { id: 'a1', kind: 'deep-scan', title: 'Deep scan?', detail: '' } });
  for (let i = 0; i < 400; i++) v = applyKbEvent(v, { t: 'span', id: `s${i}`, label: `span ${i}`, kind: 'turn', depth: 0, status: 'done' });
  return v;
}

describe('KB persistence', () => {
  it('caps code, stdout and lists, and marks a live run as aborted', () => {
    const out = sanitizeKbView(bigView())!;
    expect(out.cells[0].code.length).toBe(KB_PERSIST_CAPS.code + 1);
    expect(out.cells[0].stdout!.length).toBe(KB_PERSIST_CAPS.stdout + 1);
    expect(out.cells[0].status).toBe('error');
    expect(out.primitives[0].status).toBe('error');
    expect(out.spans.length).toBe(KB_PERSIST_CAPS.spans);
    expect(out.spans.at(-1)!.id).toBe('s399');
    expect(out.state).toBe('aborted');
    expect(out.stoppedBy).toBe('user-abort');
    expect(out.pendingApproval).toBeUndefined();
    expect(JSON.stringify(out).length).toBeLessThan(40_000);
  });

  it('keeps a finished run as is', () => {
    let v = emptyRunView('kbr_2', 'q', 1);
    v = applyKbEvent(v, {
      t: 'answer',
      text: 'A [c1]',
      status: 'ok',
      citations: [{ n: 1, docId: 'd', docName: 'D', start: 0, end: 1, quote: 'A', quoteHash: 'h', locator: { page: 1 }, tier: 'exact', verdict: 'supported' }],
    });
    v = applyKbEvent(v, { t: 'finish', status: 'ok', stoppedBy: 'done' });
    const out = sanitizeKbView(JSON.parse(JSON.stringify(v)))!;
    expect(out.state).toBe('done');
    expect(out.status).toBe('ok');
    expect(out.citations).toHaveLength(1);
    expect(out.citations[0].locator).toEqual({ page: 1 });
  });

  it('rejects junk', () => {
    expect(sanitizeKbView(null)).toBeUndefined();
    expect(sanitizeKbView({ question: 'x' })).toBeUndefined();
    expect(sanitizeKbView({ runId: 'r', spans: 'nope', citations: [{ n: 'x' }] })!.spans).toEqual([]);
  });

  it('sanitizes the conversation scope', () => {
    expect(sanitizeConversationKb({ collectionIds: ['a', 'a', 3, 'b'], profile: 'deep' })).toEqual({ collectionIds: ['a', 'b'], profile: 'deep' });
    expect(sanitizeConversationKb({ collectionIds: [] })).toBeUndefined();
    expect(sanitizeConversationKb({ collectionIds: ['a'], profile: 'weird' })).toEqual({ collectionIds: ['a'], profile: 'lookup' });
  });

  it('caps only the persisted copy', () => {
    const view = bigView();
    const conv: Conversation = {
      id: 'c',
      title: 't',
      createdAt: 1,
      updatedAt: 1,
      messages: [{ id: 'm', role: 'assistant', content: '', createdAt: 1, kb: view }],
    };
    const plain: Conversation = { ...conv, id: 'p', messages: [{ id: 'x', role: 'user', content: 'hi', createdAt: 1 }] };
    const input = { c: conv, p: plain };
    const out = capKbForPersist(input);
    expect(out.p).toBe(plain);
    expect(out.c.messages[0].kb!.cells[0].code.length).toBe(KB_PERSIST_CAPS.code + 1);
    expect(view.cells[0].code.length).toBe(10_000);
    expect(capKbForPersist({ p: plain })).toEqual({ p: plain });
  });
});
