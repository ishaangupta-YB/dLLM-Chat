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
  /** Mutable: an approved over-budget extension raises it. */
  maxTokens: number;
  private readonly now: () => number;
  private readonly startedAt: number;
  private pausedAt: number | null = null;
  private pausedMs = 0;
  private pauses = 0;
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

  /** Time spent on the run, not counting pauses (the user answering an approval). */
  get elapsedMs(): number {
    const end = this.pausedAt ?? this.now();
    return end - this.startedAt - this.pausedMs;
  }

  /** Stop the wall clock while the run waits for the user (nested calls are counted). */
  pause(): void {
    if (this.pauses++ === 0) this.pausedAt = this.now();
  }

  resume(): void {
    if (this.pauses === 0) return;
    if (--this.pauses === 0 && this.pausedAt != null) {
      this.pausedMs += Math.max(0, this.now() - this.pausedAt);
      this.pausedAt = null;
    }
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

  /**
   * Raise one budget by `factor` (over-budget approval, HiTL #4) and clear the
   * trip if it was this kind. Mutates `budgets` in place, so every holder of
   * the object (orchestrator, footer, budget events) sees the new limit.
   * Each limit grows to at least `factor - 1` of the old one past what is
   * already used, so a refused large egress or a long run still gets room.
   * `dryRun` computes the new limit without applying it (approval text).
   * Returns the old and new limits, or null for a kind that cannot grow
   * (depth, decisions).
   */
  extend(kind: BudgetKind, factor: number, opts: { dryRun?: boolean } = {}): { from: number; to: number } | null {
    const f = Math.min(Math.max(factor, 1), 4);
    const b = this.budgets;
    const u = this.used;
    const grow = (limit: number, used: number) => Math.max(limit + 1, Math.ceil(limit * f), Math.ceil(used + limit * (f - 1)));
    let from: number;
    let to: number;
    switch (kind) {
      case 'turns':
        from = b.turns;
        to = grow(b.turns, 0);
        break;
      case 'subcalls':
        from = b.subcalls;
        to = grow(b.subcalls, u.subcalls);
        break;
      case 'egress':
        from = b.egressChars;
        to = grow(b.egressChars, u.egressChars);
        break;
      case 'wallclock':
        from = b.wallclockMs;
        to = grow(b.wallclockMs, this.elapsedMs);
        break;
      case 'tokens':
        from = this.maxTokens;
        to = grow(this.maxTokens, u.tokensIn + u.tokensOut);
        break;
      default:
        return null;
    }
    if (opts.dryRun) return { from, to };
    if (kind === 'turns') b.turns = to;
    else if (kind === 'subcalls') b.subcalls = to;
    else if (kind === 'egress') b.egressChars = to;
    else if (kind === 'wallclock') b.wallclockMs = to;
    else this.maxTokens = to;
    if (this.exhausted === kind) this.exhausted = null;
    this.changed();
    return { from, to };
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
