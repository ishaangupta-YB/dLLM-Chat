import 'server-only';

// Provider configuration from the environment, read at call time (not at
// import) so tests and long-lived dev servers see changes. Secrets are only
// read here and handed to the transport; they are never logged or returned.
//
//   MODEL_PROVIDER             primary provider: mercury (default) | cloudflare
//   FALLBACK_PROVIDER          mercury | cloudflare | none. Default: the other
//                              provider when its credentials exist.
//   INCEPTION_API_KEY          Mercury (DLLM_API_KEY is the legacy name)
//   CLOUDFLARE_ACCOUNT_ID      Workers AI account (alias: CF_ID)
//   CLOUDFLARE_API_TOKEN       Workers AI token (Workers AI: Read + Edit) (alias: CF_TOKEN)
//   CLOUDFLARE_BASE_URL        override, e.g. an AI Gateway URL ending in /v1 or /compat
//   CLOUDFLARE_MODEL           default chat/agent model (default gpt-oss-120b)
//   CLOUDFLARE_DECISION_MODEL  decisions and small JSON calls (default gpt-oss-20b)
import type { ProviderId } from './types';

export const PROVIDER_IDS: readonly ProviderId[] = ['mercury', 'cloudflare'];

export const MERCURY_DEFAULT_MODEL = 'mercury-3';
export const CLOUDFLARE_DEFAULT_MODEL = '@cf/openai/gpt-oss-120b';
export const CLOUDFLARE_DEFAULT_DECISION_MODEL = '@cf/openai/gpt-oss-20b';

/**
 * Inception stops serving the API after this day (docs: "Wind-down"). After
 * it, auth/billing style errors from Mercury are read as the shutdown and
 * trigger failover instead of being shown to the user.
 */
export const MERCURY_SHUTDOWN_AT = Date.parse('2026-12-29T00:00:00Z');

function env(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

export function isProviderId(v: unknown): v is ProviderId {
  return v === 'mercury' || v === 'cloudflare';
}

export function mercuryConfigured(): boolean {
  return !!(env('INCEPTION_API_KEY') || env('DLLM_API_KEY'));
}

export interface CloudflareConfig {
  baseUrl: string;
  token: string;
}

/** Workers AI settings, or null when the account id/token (or base URL) are missing. */
export function cloudflareConfig(): CloudflareConfig | null {
  const token = env('CLOUDFLARE_API_TOKEN') ?? env('CF_TOKEN');
  if (!token) return null;
  const override = env('CLOUDFLARE_BASE_URL');
  if (override) return { baseUrl: override.replace(/\/+$/, ''), token };
  const account = env('CLOUDFLARE_ACCOUNT_ID') ?? env('CF_ID');
  if (!account || !/^[A-Za-z0-9]{1,64}$/.test(account)) return null;
  return { baseUrl: `https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1`, token };
}

export function providerConfigured(id: ProviderId): boolean {
  return id === 'mercury' ? mercuryConfigured() : cloudflareConfig() !== null;
}

export function primaryProviderId(): ProviderId {
  const v = env('MODEL_PROVIDER')?.toLowerCase();
  return isProviderId(v) ? v : 'mercury';
}

/** The configured fallback, or null (FALLBACK_PROVIDER=none, or no credentials). */
export function fallbackProviderId(): ProviderId | null {
  const v = env('FALLBACK_PROVIDER')?.toLowerCase();
  if (v === 'none' || v === 'off') return null;
  const primary = primaryProviderId();
  const candidate: ProviderId = isProviderId(v) ? v : primary === 'mercury' ? 'cloudflare' : 'mercury';
  if (candidate === primary || !providerConfigured(candidate)) return null;
  return candidate;
}

/** Default model per provider and role. */
export function defaultModelFor(provider: ProviderId, role: 'chat' | 'decision' = 'chat'): string {
  if (provider === 'mercury') return MERCURY_DEFAULT_MODEL;
  if (role === 'decision') return env('CLOUDFLARE_DECISION_MODEL') ?? CLOUDFLARE_DEFAULT_DECISION_MODEL;
  return env('CLOUDFLARE_MODEL') ?? CLOUDFLARE_DEFAULT_MODEL;
}
