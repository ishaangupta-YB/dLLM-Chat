// Request fields a ChatRequest does not model. Kept out of the contract
// (lib/ai/types.ts) on purpose: they are provider-specific escape hatches.

export interface ProviderExtras {
  /**
   * Extra body fields (e.g. Mercury `realtime`). Forwarded only by providers
   * that understand them; the OpenAI-compatible adapter drops them.
   */
  extra?: Record<string, unknown>;
}
