// Entry point of the in-browser KB agent (contracts.ts: WS-D).
//
//   const view = await runKbAgent({ runId, chatId, question, collectionIds, model, effort,
//     profile, egressMode, service, gateway: createHttpGateway(), emit, approve, signal });
//
// The optional extras (run log, memory stores, VM factory, budgets, …) are
// documented on KbRunExtras in machine.ts.
import type { KbRunView } from '../contracts';
import { hashOf } from '../rlm/hash';
import { KbAgentMachine, type KbRunInput } from './machine';

export type { KbRunExtras, KbRunInput } from './machine';

export async function runKbAgent(opts: KbRunInput): Promise<KbRunView> {
  return new KbAgentMachine(opts).run();
}

/** Deterministic run id for a (chat, turn, question) triple: a reload resumes the same run. */
export function kbRunId(chatId: string, turn: number, question: string): string {
  return `run_${hashOf(chatId, String(turn), question)}`;
}
