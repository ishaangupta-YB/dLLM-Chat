// Evaluation item and result shapes (report §6). Items are frozen by id.
import type { KbCitation, RunStatus, StopReason } from '@/lib/kb/contracts';

export interface EvalDoc {
  name: string;
  mime: string;
  /** Inline text, or a path relative to the set file. */
  text?: string;
  path?: string;
}

export interface EvalItem {
  id: string;
  question: string;
  /** Accepted answers (any match counts). Empty with unanswerable=true. */
  answers: string[];
  /** Gold evidence passages (verbatim substrings of the docs), for evidence F1. */
  evidence?: string[];
  unanswerable?: boolean;
  tags?: string[];
}

export interface EvalSet {
  name: string;
  licence: string;
  docs: EvalDoc[];
  items: EvalItem[];
}

export interface EvalResult {
  id: string;
  answer: string;
  status: RunStatus;
  stoppedBy: StopReason;
  citations: KbCitation[];
  ms: number;
  serverCalls: number;
  egressChars: number;
  costUsd: number;
  error?: string;
}

export interface ItemScore {
  id: string;
  correct: boolean;
  /** correct AND at least one citation that is verbatim in the doc and overlaps gold evidence (or any valid citation when no gold). */
  grounded: boolean;
  abstained: boolean;
  unanswerable: boolean;
  citationExact: number;
  citationTotal: number;
  evidenceF1: number | null;
}
