// Pure reducer: fold KB agent events into the run view stored on the
// assistant message. Used by the UI, the run log replay and tests.
import type { KbAgentEvent, KbRunView } from '../contracts';

export function emptyRunView(runId: string, question: string, at = Date.now()): KbRunView {
  return {
    runId,
    question,
    state: 'idle',
    spans: [],
    decisions: [],
    cells: [],
    primitives: [],
    citations: [],
    evidence: [],
    egress: [],
    startedAt: at,
  };
}

/** Replace the item with the same id, or append. Keeps order of first appearance. */
function upsert<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [...list, item];
  const next = list.slice();
  next[i] = { ...list[i], ...item };
  return next;
}

/** Returns a new view (never mutates). Text/frame events are handled by the message content, not here. */
export function applyKbEvent(view: KbRunView, e: KbAgentEvent): KbRunView {
  switch (e.t) {
    case 'run_start':
      return { ...emptyRunView(e.runId, e.question, e.at), budgets: e.budgets, provider: e.provider, model: e.model, state: 'precheck' };
    case 'state':
      return { ...view, state: e.state };
    case 'span':
      return { ...view, spans: upsert(view.spans, e) };
    case 'decision':
      return { ...view, decisions: upsert(view.decisions, e) };
    case 'cell':
      return { ...view, cells: upsert(view.cells, e) };
    case 'primitive':
      return { ...view, primitives: upsert(view.primitives, e) };
    case 'citation': {
      const others = view.citations.filter((c) => c.n !== e.citation.n);
      return { ...view, citations: [...others, e.citation].sort((a, b) => a.n - b.n) };
    }
    case 'evidence':
      return view.evidence.some((x) => x.eid === e.entry.eid) ? view : { ...view, evidence: [...view.evidence, e.entry] };
    case 'budget':
      return { ...view, usage: e.usage, budgets: e.budgets };
    case 'egress':
      return { ...view, egress: [...view.egress, e] };
    case 'approval':
      return { ...view, pendingApproval: e.request };
    case 'approval_resolved':
      return view.pendingApproval?.id === e.response.id ? { ...view, pendingApproval: undefined } : view;
    case 'answer':
      return { ...view, citations: e.citations, status: e.status, unanswered: e.unanswered, state: 'answer' };
    case 'finish':
      return {
        ...view,
        status: e.status,
        stoppedBy: e.stoppedBy,
        state: e.status === 'failed' ? 'failed' : e.stoppedBy === 'user-abort' ? 'aborted' : 'done',
        finishedAt: Date.now(),
        pendingApproval: undefined,
      };
    case 'error':
      return { ...view, error: e.message };
    case 'text':
    case 'frame':
      return view;
  }
}

export function replayKbEvents(events: readonly KbAgentEvent[]): KbRunView | undefined {
  let view: KbRunView | undefined;
  for (const e of events) {
    if (e.t === 'run_start') view = applyKbEvent(emptyRunView(e.runId, e.question, e.at), e);
    else if (view) view = applyKbEvent(view, e);
  }
  return view;
}
