// Evaluation item and result shapes (report §6; benchmark suite: docs/kb/BENCH.md).
// Items are frozen by id. Every field added for the benchmark suite is optional,
// so the committed smoke set and its recordings keep working unchanged.
import type { KbCitation, RunStatus, StopReason } from '@/lib/kb/contracts';

export interface EvalDoc {
  name: string;
  mime: string;
  /** Inline text, or a path relative to the set file. */
  text?: string;
  path?: string;
  /**
   * Collection the doc is ingested into (default "eval"). Items run against
   * the collection named by EvalItem.collection, so a set can hold one shared
   * corpus (MultiHop-RAG) or one library per question (FinanceBench, oracle runs).
   */
  collection?: string;
}

export interface EvalItem {
  id: string;
  question: string;
  /** Accepted answers (any match counts). Empty with unanswerable=true. */
  answers: string[];
  /** Gold evidence passages (verbatim substrings of the docs), for evidence F1. */
  evidence?: string[];
  /** Names (EvalDoc.name) of the documents that hold the evidence, for document recall. */
  goldDocs?: string[];
  unanswerable?: boolean;
  tags?: string[];
  /** Reasoning type for stratified reporting (e.g. bridge, comparison, temporal, numeric). */
  type?: string;
  /** Pre-registered split: "dev" is used for tuning, "test" is reported once per configuration. */
  split?: 'dev' | 'test';
  /** Collection to scope the run to (default "eval"). */
  collection?: string;
  /** Dataset-specific fields kept for the judge (e.g. FRAMES reasoning_types). Never shown to the agent. */
  meta?: Record<string, unknown>;
}

export interface EvalSet {
  name: string;
  licence: string;
  /** Where the data came from (dataset id, revision, URL). */
  source?: string;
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
  /**
   * What the generator saw: the printed output of every root-agent cell, in
   * order (the RLM's "retrieved context"). Used by the RAGAS context metrics.
   */
  contexts?: string[];
  /** Names of documents the agent touched (read, searched hits, cited). */
  touchedDocs?: string[];
  turns?: number;
  inputTokens?: number;
  outputTokens?: number;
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
  /** Share of goldDocs that some citation points into (null without goldDocs). */
  citedDocRecall?: number | null;
  /** Token F1 of the answer against the best gold answer (SQuAD/HotpotQA style; null when unanswerable). */
  answerF1?: number | null;
}
