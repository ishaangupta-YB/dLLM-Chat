// Run-wide budgets with reserve-before-call semantics (rlm-ig budget.py
// Ledger). A call is counted when it is reserved, before the request is
// made, so parallel fan-out cannot overshoot together. All limits are OR-ed
// stop conditions; the first one to trip is remembered as the stop reason.
import type { BudgetKind, BudgetUsage, KbBudgets } from '../contracts';
import type { MessageUsage } from '@/lib/types';

export class BudgetExceeded extends Error {
  readonly kind: BudgetKind;
  constructor(kind: BudgetKind, message: string) {
    super(message);
    this.name = 'BudgetExceeded';
    this.kind = kind;
  }
}

export interface LedgerOptions {
  now?: () => number;
  /** Total model tokens (in + out) per question. KbBudgets has no token field; default 2M. */
  maxTokens?: number;
  /** USD per million tokens, for the cost meter. */
  priceIn?: number;
  priceOut?: number;
}

/** Kinds reserved per call. `turns` is the root's own step counter. */
export type ReservableKind = 'turns' | 'subcalls' | 'decisions';

export class BudgetLedger {
  readonly budgets: KbBudgets;
  readonly maxTokens: number;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly priceIn: number;
  private readonly priceOut: number;
  private used = { turns: 0, subcalls: 0, decisions: 0, egressChars: 0, tokensIn: 0, tokensOut: 0, depth: 0 };
  /** First budget that tripped (sticky). */
  exhausted: BudgetKind | null = null;
  private grace = 0;
  private listeners = new Set<() => void>();

  constructor(budgets: KbBudgets, opts: LedgerOptions = {}) {
    this.budgets = budgets;
    this.now = opts.now ?? (() => Date.now());
    this.startedAt = this.now();
    this.maxTokens = opts.maxTokens ?? 2_000_000;
    this.priceIn = opts.priceIn ?? 0;
    this.priceOut = opts.priceOut ?? 0;
  }

  get elapsedMs(): number {
    return this.now() - this.startedAt;
  }

  /** Subscribe to usage changes (budget events). */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed() {
    for (const fn of this.listeners) fn();
  }

  /** Why no further call may start, or null. Turns are per agent and handled by the loop. */
  reason(): BudgetKind | null {
    if (this.exhausted) return this.exhausted;
    const b = this.budgets;
    const u = this.used;
    if (u.subcalls >= b.subcalls) return 'subcalls';
    if (u.decisions >= b.decisions) return 'decisions';
    if (u.egressChars >= b.egressChars) return 'egress';
    if (this.elapsedMs >= b.wallclockMs) return 'wallclock';
    if (u.tokensIn + u.tokensOut >= this.maxTokens) return 'tokens';
    return null;
  }

  describe(kind: BudgetKind): string {
    const b = this.budgets;
    const u = this.used;
    switch (kind) {
      case 'turns':
        return `turn limit reached (${u.turns} of ${b.turns} turns)`;
      case 'subcalls':
        return `sub-call limit reached (${u.subcalls} of ${b.subcalls} calls)`;
      case 'decisions':
        return `decision limit reached (${u.decisions} of ${b.decisions} calls)`;
      case 'egress':
        return `egress limit reached (${u.egressChars.toLocaleString('en-US')} of ${b.egressChars.toLocaleString('en-US')} characters)`;
      case 'wallclock':
        return `time limit reached (${Math.round(this.elapsedMs / 1000)} s of ${Math.round(b.wallclockMs / 1000)} s)`;
      case 'tokens':
        return `token limit reached (${(u.tokensIn + u.tokensOut).toLocaleString('en-US')} of ${this.maxTokens.toLocaleString('en-US')})`;
      case 'depth':
        return `depth limit reached (${b.depth})`;
    }
  }

  /** Mark a budget as tripped without reserving (e.g. a refused egress). */
  trip(kind: BudgetKind): void {
    if (!this.exhausted) this.exhausted = kind;
    this.changed();
  }

  private take(kind: BudgetKind): void {
    if (this.grace > 0) {
      this.grace--;
      return;
    }
    if (!this.exhausted) this.exhausted = kind;
    this.changed();
    throw new BudgetExceeded(kind, this.describe(kind));
  }

  /** Claim `n` calls of a kind or throw BudgetExceeded. */
  reserve(kind: ReservableKind, n = 1): void {
    if (kind === 'turns') {
      // Root turns: only global stops block a turn; the turn cap is the loop's.
      const why = this.reason();
      if (why) this.take(why);
      this.used.turns += n;
      this.changed();
      return;
    }
    const cap = kind === 'subcalls' ? this.budgets.subcalls : this.budgets.decisions;
    const why = this.reason() ?? (this.used[kind] + n > cap ? kind : null);
    if (why) this.take(why);
    this.used[kind] += n;
    this.changed();
  }

  /** Whether `chars` more egress would fit (no side effects). */
  fitsEgress(chars: number): boolean {
    return this.used.egressChars + chars <= this.budgets.egressChars;
  }

  /** Reserve characters of document text about to leave the device. */
  reserveEgress(chars: number): void {
    if (chars <= 0) return;
    // Only the egress cap blocks: other budgets at their cap do not stop the call already reserved.
    const why = this.used.egressChars + chars > this.budgets.egressChars ? 'egress' : null;
    if (why) this.take(why);
    this.used.egressChars += chars;
    this.changed();
  }

  refund(kind: ReservableKind | 'egress', n = 1): void {
    if (kind === 'egress') this.used.egressChars = Math.max(0, this.used.egressChars - n);
    else this.used[kind] = Math.max(0, this.used[kind] - n);
    this.changed();
  }

  /** Check a child at `depth` may start (root is depth 0). */
  checkDepth(depth: number): void {
    if (depth > this.budgets.depth) throw new BudgetExceeded('depth', this.describe('depth'));
    this.used.depth = Math.max(this.used.depth, depth);
  }

  /** Add tokens of a finished call (the call itself was counted at reserve). */
  record(usage: MessageUsage | undefined): void {
    if (!usage) return;
    this.used.tokensIn += usage.promptTokens || 0;
    // completion_tokens already includes reasoning tokens (OpenAI usage semantics).
    this.used.tokensOut += usage.completionTokens || 0;
    this.changed();
  }

  /** Permit a few calls past the limit so the root agent can wrap up. */
  allowGrace(calls = 1): void {
    this.grace = calls;
  }

  get counts(): Readonly<typeof this.used> {
    return this.used;
  }

  usage(): BudgetUsage {
    const u = this.used;
    return {
      turns: u.turns,
      depth: u.depth,
      subcalls: u.subcalls,
      decisions: u.decisions,
      egressChars: u.egressChars,
      elapsedMs: Math.max(0, Math.round(this.elapsedMs)),
      tokensIn: u.tokensIn,
      tokensOut: u.tokensOut,
      costUsd: (u.tokensIn * this.priceIn + u.tokensOut * this.priceOut) / 1_000_000,
    };
  }
}
