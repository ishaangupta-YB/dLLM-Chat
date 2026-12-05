import 'server-only';

// Cloudflare Workers AI through its OpenAI-compatible endpoint:
//   POST https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1/chat/completions
//   Authorization: Bearer CLOUDFLARE_API_TOKEN
// CLOUDFLARE_BASE_URL may point at an AI Gateway instead (caching, logs,
// per-gateway rate limits). Text generation is limited to 300 requests/min
// per account; 429s are retried by the model client with full jitter.
import { cloudflareConfig } from '../config';
import { OpenAiCompatibleProvider } from './openai-compatible';

export function createCloudflareProvider(fetchImpl?: typeof fetch): OpenAiCompatibleProvider {
  return new OpenAiCompatibleProvider({
    id: 'cloudflare',
    label: 'Cloudflare Workers AI',
    config: cloudflareConfig,
    fetchImpl,
  });
}
