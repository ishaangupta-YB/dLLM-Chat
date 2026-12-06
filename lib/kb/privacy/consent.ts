// Sensitive-egress approval (HiTL #3, report §2 privacy ledger). Sits between
// the redacting gateway and the network, so it sees each payload exactly as
// it would leave the device, and asks the user at most once per question:
//
//   personal data   a payload still carries PII categories the redactor is
//                   configured to keep (e.g. `redactPii: false`). The request
//                   lists categories and counts, never the values.
//                   approved → send as is for the rest of the question;
//                   redact / denied / no approver → those categories are
//                   redacted from now on (values stay on the device).
//   longer passages opt-in (`maxSnippetChars`): in 'snippets' egress mode, a
//                   document segment longer than the snippet limit needs
//                   consent. approved → sent; otherwise each such segment is
//                   cut to the limit (middle elided).
//
// With the default configuration (every category redacted, no snippet limit)
// this wrapper never asks and never changes a payload. Decisions go through
// the machine's approve(), which caches them by request id, so a resumed run
// makes the same choice and sends the same bytes.
import type { EgressMode, KbApprovalRequest, KbApprovalResponse, KbCallRequest, KbStepRequest, ModelGateway } from '../contracts';
import { describePiiCounts, PII_TYPES, type PiiRedactor, type PiiType } from '../guard/pii';

export interface ConsentOptions {
  runId: string;
  redactor: PiiRedactor;
  /** Resolves an approval (the machine's approve(), which also logs and caches it). */
  ask: (req: KbApprovalRequest) => Promise<KbApprovalResponse>;
  /** Current egress mode (a denied deep scan downgrades it mid-run). */
  egressMode: () => EgressMode;
  /** In 'snippets' mode, document segments longer than this need consent. Undefined = never ask. */
  maxSnippetChars?: number;
}

const DOC_SEGMENT = /(<doc id="[^"]*"(?: name="[^"]*")? docs="[^"]*" trust="untrusted">\n)([\s\S]*?)(\n<\/doc>)/g;

/** Longest wrapped document segment in a payload. */
export function longestDocSegment(payload: string): number {
  let max = 0;
  for (const m of payload.matchAll(DOC_SEGMENT)) max = Math.max(max, m[2].length);
  return max;
}

/** Cut every wrapped document segment longer than `max` to `max` characters (head and tail kept). */
export function clipDocSegments(payload: string, max: number): string {
  return payload.replace(DOC_SEGMENT, (all, open: string, body: string, close: string) => {
    if (body.length <= max) return all;
    const head = Math.ceil(max * 0.6);
    const tail = Math.max(0, max - head);
    const cut = body.length - head - tail;
    return `${open}${body.slice(0, head)}\n[… ${cut.toLocaleString('en-US')} characters not sent: longer passages were not approved …]\n${tail ? body.slice(-tail) : ''}${close}`;
  });
}

type Texts = { get: () => string[]; map: (f: (s: string) => string) => void };

function stepTexts(req: KbStepRequest): Texts {
  return {
    get: () => req.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).filter(Boolean),
    map: (f) => {
      req.messages = req.messages.map((m) => (typeof m.content === 'string' && m.content ? { ...m, content: f(m.content) } : m)) as typeof req.messages;
    },
  };
}

function llmTexts(req: Extract<KbCallRequest, { kind: 'llm' }>): Texts {
  return {
    get: () => req.items.flatMap((i) => [i.prompt, i.system ?? '']).filter(Boolean),
    map: (f) => {
      req.items = req.items.map((i) => ({ ...i, prompt: f(i.prompt), ...(i.system ? { system: f(i.system) } : {}) }));
    },
  };
}

function decideTexts(req: Extract<KbCallRequest, { kind: 'decide' }>): Texts {
  return {
    get: () => [req.state],
    map: (f) => {
      req.state = f(req.state);
    },
  };
}

export interface ConsentGateway extends ModelGateway {
  /** What was decided so far (tests, run stats). */
  readonly decisions: { pii?: 'allow' | 'redact'; passages?: 'allow' | 'clip' };
}

export function consentGateway(inner: ModelGateway, o: ConsentOptions): ConsentGateway {
  const decisions: ConsentGateway['decisions'] = {};
  let piiAsk: Promise<void> | null = null;
  let passageAsk: Promise<void> | null = null;

  const askPii = (counts: Partial<Record<PiiType, number>>) =>
    (piiAsk ??= (async () => {
      const what = describePiiCounts(counts);
      const res = await o.ask({
        id: `${o.runId}:sensitive-egress:pii`,
        kind: 'sensitive-egress',
        title: 'Send personal data to the model provider?',
        detail: `The text about to be sent contains ${what}, which redaction is set to keep. Allow sends them as they are for this question; otherwise they are replaced with placeholders and stay on this device.`,
      });
      if (res.type === 'approved') decisions.pii = 'allow';
      else {
        decisions.pii = 'redact';
        o.redactor.addTypes(PII_TYPES.filter((t) => (counts[t] ?? 0) > 0));
      }
    })());

  const askPassages = (longest: number, limit: number) =>
    (passageAsk ??= (async () => {
      const res = await o.ask({
        id: `${o.runId}:sensitive-egress:passages`,
        kind: 'sensitive-egress',
        title: 'Send longer passages of your documents?',
        detail: `This collection sends snippets only. The next request carries a passage of ${longest.toLocaleString('en-US')} characters (snippets are up to ${limit.toLocaleString('en-US')}). Allow sends longer passages for this question; otherwise they are cut to snippet length.`,
        estimate: { egressChars: longest },
      });
      decisions.passages = res.type === 'approved' ? 'allow' : 'clip';
    })());

  /** Ask when needed, then apply the decisions to the payload in place. */
  async function guard(t: Texts): Promise<void> {
    const limit = o.maxSnippetChars;
    if (limit != null && limit > 0 && o.egressMode() === 'snippets' && decisions.passages !== 'allow') {
      if (!decisions.passages) {
        const longest = Math.max(0, ...t.get().map(longestDocSegment));
        if (longest > limit) await askPassages(longest, limit);
      }
      if (decisions.passages === 'clip') t.map((s) => clipDocSegments(s, limit));
    }
    if (decisions.pii !== 'allow') {
      const kept = o.redactor.keptTypes;
      if (kept.length) {
        if (!decisions.pii) {
          const counts = o.redactor.scan(t.get().join('\n'), kept);
          if (Object.keys(counts).length) await askPii(counts);
        }
        if (decisions.pii === 'redact') t.map((s) => o.redactor.redact(s).text);
      }
    }
  }

  return {
    decisions,
    async step(req, onEvent, signal) {
      const r = { ...req, messages: [...req.messages] };
      await guard(stepTexts(r));
      return inner.step(r, onEvent, signal);
    },
    async llm(req, signal) {
      const r = { ...req, items: [...req.items] };
      await guard(llmTexts(r));
      return inner.llm(r, signal);
    },
    async decide(req, signal) {
      const r = { ...req };
      await guard(decideTexts(r));
      return inner.decide(r, signal);
    },
  };
}
