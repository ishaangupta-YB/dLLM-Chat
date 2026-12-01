import 'server-only';
// CONTRACT STUB (Phase 0). Workstream 1A implements these exact signatures in
// lib/sandbox/{client,ownership,access,quota,config}.ts and re-exports them
// here. Other workstreams import ONLY from '@/lib/sandbox/server'.
import type { NextRequest } from 'next/server';
import type { Sandbox } from 'e2b';
import type { Sandbox as DesktopSandbox } from '@e2b/desktop';
import type { SandboxKind, SandboxRef } from './types';

export interface SandboxAuth {
  /** Raw owner id from the x-dllm-owner header (never logged, never sent to E2B). */
  ownerId: string;
  /** HMAC(owner-hash subkey, ownerId) hex, first 32 chars. Goes into metadata.owner. */
  ownerHash: string;
  /** E2B key to use: the client's BYOK key, or the server's E2B_API_KEY/SANDBOX_KEY. */
  apiKey: string;
  /** true when apiKey came from the client (no budget/kill-switch, no access code). */
  byok: boolean;
}

export type AuthResult = { ok: true; auth: SandboxAuth } | { ok: false; response: Response };

/**
 * Same-origin + rate limit (lib/server/guard.ts), owner header, access gate
 * (BYOK key, or SANDBOX_ACCESS_CODE, or SANDBOX_OPEN=1 / config.open),
 * kill switch and daily budget. Use in every sandbox-touching route.
 */
export declare function authorize(req: NextRequest, scope: string, limitPerMinute: number): Promise<AuthResult>;

/** Variant for /api/chat and /api/code: returns null when sandbox access is not available (feature off). */
export declare function authorizeOptional(req: NextRequest): Promise<SandboxAuth | null>;

export class SandboxError extends Error {
  constructor(
    message: string,
    /** HTTP status to return; 404 for any ownership failure (never 403). */
    public status: number,
    public code: 'not_found' | 'quota' | 'rate_limited' | 'budget' | 'disabled' | 'upstream' | 'bad_request',
  ) {
    super(message);
  }
}

/** Quota checks, idempotent create with policy (timeouts, lifecycle, network, metadata). */
export declare function createSandbox(
  auth: SandboxAuth,
  kind: SandboxKind,
  opts: { conversationId: string; requestId: string },
): Promise<{ sandbox: Sandbox; ref: SandboxRef }>;

/** Create a desktop and start its auth-protected noVNC stream. ref.streamUrl is view-only. */
export declare function createDesktop(
  auth: SandboxAuth,
  opts: { conversationId: string; requestId: string },
): Promise<{ desktop: DesktopSandbox; ref: SandboxRef }>;

/** Verify token + metadata.owner + kind, resume if paused, extend the idle timer. Throws SandboxError(404). */
export declare function connectOwned(auth: SandboxAuth, sandboxId: string, token: string, kind?: SandboxKind): Promise<Sandbox>;
export declare function connectDesktop(auth: SandboxAuth, sandboxId: string, token: string): Promise<DesktopSandbox>;

/** Stream URL for an owned desktop (interactive=true for take over). */
export declare function desktopStreamUrl(desktop: DesktopSandbox, interactive: boolean): Promise<string>;

/** Heartbeat: extend idle timer; enforce hard cap (pause code / kill desktop). */
export declare function heartbeatOwned(
  auth: SandboxAuth,
  sandboxId: string,
  token: string,
): Promise<{ status: 'ready' | 'paused' | 'killed'; expiresAt?: number; message?: string }>;

/** Release: pause (code) or kill (desktop, or kill=true). Idempotent. */
export declare function releaseOwned(auth: SandboxAuth, sandboxId: string, token: string, kill?: boolean): Promise<void>;

/** Extend the idle timer of an already-connected sandbox (agent steps). */
export declare function touch(sandbox: Sandbox, kind: SandboxKind): Promise<void>;

/** Signed capability token for (sandboxId, ownerHash, kind). */
export declare function signSandboxToken(sandboxId: string, ownerHash: string, kind: SandboxKind): string;
export declare function verifySandboxToken(token: string, sandboxId: string, ownerHash: string, kind: SandboxKind): boolean;
