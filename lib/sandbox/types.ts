// Shared sandbox contracts (client and server). No secrets here.
import { z } from 'zod';
import type { SandboxKind } from './policy';

export type { SandboxKind };

export type SandboxStatus = 'starting' | 'ready' | 'paused' | 'killed' | 'error';

/** What the browser holds for a sandbox it owns. The token proves ownership. */
export interface SandboxRef {
  id: string;
  kind: SandboxKind;
  /** HMAC capability token from /api/sandbox/create (lib/sandbox/ownership.ts). */
  token: string;
  status: SandboxStatus;
  /** Code sandboxes: public dev-server URL (https://5173-<id>.e2b.app). */
  previewUrl?: string;
  /**
   * Desktop sandboxes: noVNC URL incl. the per-session password. Never
   * persisted to localStorage (desktops are short-lived and the URL grants control).
   */
  streamUrl?: string;
  /** Android devices: POST endpoint for taps/typing (owner only; never persisted). */
  inputUrl?: string;
  /** Epoch ms the current run started (for the Live badge). */
  startedAt: number;
  /** Epoch ms E2B will act on the idle timer, if known. */
  expiresAt?: number;
  conversationId?: string;
}

/** Request headers every sandbox route reads (set by lib/sandbox/client-api.ts). */
export const SANDBOX_HEADERS = {
  owner: 'x-dllm-owner',
  access: 'x-dllm-access',
  e2bKey: 'x-dllm-e2b-key',
} as const;

export const OwnerIdSchema = z.string().regex(/^[A-Za-z0-9_-]{32,64}$/);
export const SandboxIdSchema = z.string().regex(/^[a-z0-9]{8,40}$/);
export const TokenSchema = z.string().regex(/^[A-Za-z0-9_-]{20,128}$/);
export const KindSchema = z.enum(['code', 'desktop', 'android', 'device']);

export const CreateBodySchema = z.object({
  kind: KindSchema,
  conversationId: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
  /** Client nonce for double-click/retry safety (becomes the E2B idempotency key). */
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
});

export const RefBodySchema = z.object({ sandboxId: SandboxIdSchema, token: TokenSchema });

export const ConnectBodySchema = RefBodySchema.extend({
  /** Desktop: return an interactive stream URL (take over). */
  interactive: z.boolean().optional(),
});

export const ReleaseBodySchema = RefBodySchema.extend({
  /** kill instead of the kind's default (pause for code, kill for desktop). */
  kill: z.boolean().optional(),
});

export type CreateBody = z.infer<typeof CreateBodySchema>;
export type RefBody = z.infer<typeof RefBodySchema>;
export type ConnectBody = z.infer<typeof ConnectBodySchema>;
export type ReleaseBody = z.infer<typeof ReleaseBodySchema>;

/** Response of create / connect / status. */
export interface SandboxInfoResponse {
  sandbox: Omit<SandboxRef, 'conversationId'>;
}

/** Response of GET-like status checks for the feature as a whole. */
export interface SandboxFeatureStatus {
  /** Server has an E2B key (or the client sent one) and the kill switch is off. */
  enabled: boolean;
  /** Why disabled: 'no_key' | 'kill_switch' | 'access_required' | 'budget'. */
  reason?: 'no_key' | 'kill_switch' | 'access_required' | 'budget';
  /** Vision computer use available (server or BYOK Anthropic key). */
  computerUse: boolean;
  running: number;
  maxRunning: number;
}
