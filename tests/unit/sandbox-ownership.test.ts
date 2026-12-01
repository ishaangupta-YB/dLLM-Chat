import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

let own: typeof import('@/lib/sandbox/ownership');

beforeAll(async () => {
  process.env.SANDBOX_TOKEN_SECRET = 'test-root-secret-0123456789-abcdefghijkl';
  own = await import('@/lib/sandbox/ownership');
});

const ID = 'i1abcdefghijklmnopqr';
const OWNER_ID = 'A'.repeat(32);

describe('ownerHash', () => {
  it('is stable, 32 lowercase hex chars, and differs per owner', () => {
    const a = own.ownerHash(OWNER_ID);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(own.ownerHash(OWNER_ID)).toBe(a);
    expect(own.ownerHash('B'.repeat(32))).not.toBe(a);
  });

  it('is keyed (not a plain sha256 of the id)', async () => {
    const { createHash } = await import('node:crypto');
    expect(own.ownerHash(OWNER_ID)).not.toBe(createHash('sha256').update(OWNER_ID).digest('hex').slice(0, 32));
  });
});

describe('sandbox tokens', () => {
  const owner = 'f'.repeat(32);

  it('verifies a token it signed', () => {
    const t = own.signSandboxToken(ID, owner, 'code');
    expect(t).toMatch(/^[A-Za-z0-9_-]{20,128}$/);
    expect(own.verifySandboxToken(t, ID, owner, 'code')).toBe(true);
  });

  it('rejects a tampered id, owner or kind', () => {
    const t = own.signSandboxToken(ID, owner, 'code');
    expect(own.verifySandboxToken(t, 'i1abcdefghijklmnopqs', owner, 'code')).toBe(false);
    expect(own.verifySandboxToken(t, ID, 'e'.repeat(32), 'code')).toBe(false);
    expect(own.verifySandboxToken(t, ID, owner, 'desktop')).toBe(false);
  });

  it('rejects wrong lengths and junk without throwing', () => {
    const t = own.signSandboxToken(ID, owner, 'code');
    expect(own.verifySandboxToken(t.slice(0, -1), ID, owner, 'code')).toBe(false);
    expect(own.verifySandboxToken(`${t}A`, ID, owner, 'code')).toBe(false);
    expect(own.verifySandboxToken('', ID, owner, 'code')).toBe(false);
    expect(own.verifySandboxToken('x'.repeat(5000), ID, owner, 'code')).toBe(false);
    // A one-character flip in the middle.
    const flipped = t.slice(0, 10) + (t[10] === 'A' ? 'B' : 'A') + t.slice(11);
    expect(own.verifySandboxToken(flipped, ID, owner, 'code')).toBe(false);
  });

  it('tokenKind finds the kind a token was issued for', () => {
    expect(own.tokenKind(own.signSandboxToken(ID, owner, 'desktop'), ID, owner)).toBe('desktop');
    expect(own.tokenKind(own.signSandboxToken(ID, owner, 'code'), ID, owner)).toBe('code');
    expect(own.tokenKind('nope-nope-nope-nope-nope', ID, owner)).toBeNull();
  });
});

describe('derived values', () => {
  it('VNC passwords are deterministic, 8 alnum chars, and full != view', () => {
    const a = own.vncPasswords(ID);
    expect(a).toEqual(own.vncPasswords(ID));
    expect(a.full).toMatch(/^[A-Za-z0-9]{8}$/);
    expect(a.view).toMatch(/^[A-Za-z0-9]{8}$/);
    expect(a.full).not.toBe(a.view);
    expect(own.vncPasswords('i2abcdefghijklmnopqr').full).not.toBe(a.full);
  });

  it('idempotency keys fit the E2B format', () => {
    const k = own.idempotencyKey('a'.repeat(32), 'code', 'Req_ID-123456');
    expect(k).toMatch(/^[a-z0-9-]{1,255}$/);
    expect(own.idempotencyKey('a'.repeat(32), 'code', 'Req_ID-123456')).toBe(k);
    expect(own.idempotencyKey('a'.repeat(32), 'desktop', 'Req_ID-123456')).not.toBe(k);
  });
});
