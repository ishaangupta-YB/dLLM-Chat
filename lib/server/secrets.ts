import 'server-only';
import { createHmac, randomBytes } from 'node:crypto';

// One root secret (SANDBOX_TOKEN_SECRET) is stretched into purpose-bound
// subkeys so the owner sets a single value. AGENT_APPROVAL_SECRET may override
// the approvals subkey. Without a root secret (local dev only) a per-process
// random key is used: tokens then stop verifying after a restart and across
// serverless instances, so production refuses to run sandbox features.

let devRoot: Buffer | null = null;

export function hasRootSecret(): boolean {
  return (process.env.SANDBOX_TOKEN_SECRET ?? '').trim().length >= 32;
}

function root(): Buffer {
  const env = (process.env.SANDBOX_TOKEN_SECRET ?? '').trim();
  if (env.length >= 32) return Buffer.from(env, 'utf8');
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SANDBOX_TOKEN_SECRET (32+ chars) is required in production.');
  }
  if (!devRoot) {
    devRoot = randomBytes(32);
    console.warn('[secrets] SANDBOX_TOKEN_SECRET not set: using a per-process dev key.');
  }
  return devRoot;
}

export type SecretPurpose = 'sandbox-token' | 'approval' | 'owner-hash';

export function subkey(purpose: SecretPurpose): Buffer {
  if (purpose === 'approval') {
    const o = (process.env.AGENT_APPROVAL_SECRET ?? '').trim();
    if (o.length >= 32) return Buffer.from(o, 'utf8');
  }
  return createHmac('sha256', root()).update(`dllm-chat/v3/${purpose}`).digest();
}
