import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPROVAL_TTL_MS,
  approvalExpiresAt,
  desktopForRequest,
  formatCost,
  formatElapsed,
  isApprovalExpired,
  liveSummary,
  noteApprovalSeen,
  runningRefs,
  useSandboxStore,
} from '@/lib/store/sandbox-store';
import { estimateCostUsd, RESOURCES } from '@/lib/sandbox/policy';
import type { SandboxRef } from '@/lib/sandbox/types';

const ref = (over: Partial<SandboxRef> = {}): SandboxRef => ({
  id: 'sbxdesktop01',
  kind: 'desktop',
  token: 'tok_aaaaaaaaaaaaaaaaaaaaaaaa',
  status: 'ready',
  startedAt: 1_000,
  streamUrl: 'https://6080-sbxdesktop01.e2b.app/vnc.html?password=x',
  ...over,
});

const initial = useSandboxStore.getState();

beforeEach(() => {
  useSandboxStore.setState(
    {
      ...initial,
      byConversation: {},
      status: null,
      statusAt: 0,
      statusLoading: false,
      statusError: null,
      panelConversationId: null,
      takeover: null,
    },
    true,
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('sandbox store refs', () => {
  it('stores a ref per conversation and kind', () => {
    const s = useSandboxStore.getState();
    s.setRef('c1', ref());
    s.setRef('c1', ref({ id: 'sbxcode00001', kind: 'code', streamUrl: undefined }));
    const c1 = useSandboxStore.getState().byConversation.c1;
    expect(c1.desktop?.id).toBe('sbxdesktop01');
    expect(c1.desktop?.conversationId).toBe('c1');
    expect(c1.code?.id).toBe('sbxcode00001');
  });

  it('updates by id and ignores unknown ids', () => {
    const s = useSandboxStore.getState();
    s.setRef('c1', ref({ status: 'starting' }));
    expect(s.updateById('sbxdesktop01', { status: 'ready', expiresAt: 99 })).toBe(true);
    expect(useSandboxStore.getState().byConversation.c1.desktop).toMatchObject({ status: 'ready', expiresAt: 99 });
    expect(s.updateById('nope', { status: 'ready' })).toBe(false);
  });

  it('markEnded drops the stream URL and clears a take-over of that sandbox', () => {
    const s = useSandboxStore.getState();
    s.setRef('c1', ref());
    s.setTakeover({ conversationId: 'c1', sandboxId: 'sbxdesktop01', phase: 'active', url: 'https://x' });
    s.markEnded('sbxdesktop01');
    const st = useSandboxStore.getState();
    expect(st.byConversation.c1.desktop?.status).toBe('killed');
    expect(st.byConversation.c1.desktop?.streamUrl).toBeUndefined();
    expect(st.takeover).toBeNull();
  });

  it('desktopForRequest returns only a live desktop with a token', () => {
    const s = useSandboxStore.getState();
    expect(desktopForRequest('c1')).toBeUndefined();
    s.setRef('c1', ref());
    expect(desktopForRequest('c1')).toEqual({ id: 'sbxdesktop01', token: 'tok_aaaaaaaaaaaaaaaaaaaaaaaa' });
    s.markEnded('sbxdesktop01');
    expect(desktopForRequest('c1')).toBeUndefined();
  });

  it('runningRefs lists live sandboxes oldest first', () => {
    const s = useSandboxStore.getState();
    s.setRef('c1', ref({ startedAt: 5_000 }));
    s.setRef('c2', ref({ id: 'sbxdesktop02', startedAt: 2_000 }));
    s.setRef('c3', ref({ id: 'sbxdesktop03', status: 'killed' }));
    expect(runningRefs(useSandboxStore.getState().byConversation).map((r) => r.id)).toEqual(['sbxdesktop02', 'sbxdesktop01']);
  });

  it('panel and removeConversation', () => {
    const s = useSandboxStore.getState();
    s.setRef('c1', ref());
    s.openPanel('c1');
    expect(useSandboxStore.getState().panelConversationId).toBe('c1');
    s.closePanel();
    expect(useSandboxStore.getState().panelConversationId).toBeNull();
    s.removeConversation('c1');
    expect(useSandboxStore.getState().byConversation.c1).toBeUndefined();
  });
});

describe('live summary', () => {
  it('sums the estimated cost and reports elapsed time from the oldest', () => {
    const now = 1_000 + 600_000; // 10 minutes
    const r = [ref()];
    const { seconds, costUsd } = liveSummary(r, now);
    expect(seconds).toBe(600);
    const d = RESOURCES.desktop;
    expect(costUsd).toBeCloseTo(estimateCostUsd(600, d.cpuCount, d.memoryMB), 10);
    expect(liveSummary([], now)).toEqual({ seconds: 0, costUsd: 0 });
  });

  it('formats elapsed and cost', () => {
    expect(formatElapsed(0)).toBe('0:00');
    expect(formatElapsed(75)).toBe('1:15');
    expect(formatElapsed(3_725)).toBe('1:02:05');
    expect(formatCost(0)).toBe('$0.00');
    expect(formatCost(0.004)).toBe('<$0.01');
    expect(formatCost(0.256)).toBe('$0.26');
  });
});

describe('feature status cache', () => {
  const status = { enabled: true, computerUse: false, running: 0, maxRunning: 6 };

  it('fetches once, caches, and refetches when forced or invalidated', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(status), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const s = useSandboxStore.getState();
    const [a, b] = await Promise.all([s.refreshStatus(), s.refreshStatus()]);
    expect(a).toEqual(status);
    expect(b).toEqual(status);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await s.refreshStatus();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await s.refreshStatus({ force: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    s.invalidateStatus();
    await s.refreshStatus();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/sandbox/status');
    expect((init.headers as Record<string, string>)['x-dllm-owner']).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it('records an error without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'nope' } }), { status: 500 })));
    const r = await useSandboxStore.getState().refreshStatus({ force: true });
    expect(r).toBeNull();
    expect(useSandboxStore.getState().statusError).toBe('nope');
    expect(useSandboxStore.getState().statusLoading).toBe(false);
  });
});

describe('approval expiry', () => {
  const token = (exp: number) => `${Buffer.from(JSON.stringify({ v: 1, exp })).toString('base64url')}.sig`;

  it('reads exp from the token payload', () => {
    expect(approvalExpiresAt(token(12_345))).toBe(12_345);
    expect(isApprovalExpired(token(Date.now() + 60_000))).toBe(false);
    expect(isApprovalExpired(token(Date.now() - 1))).toBe(true);
  });

  it('treats empty tokens as expired', () => {
    expect(isApprovalExpired('')).toBe(true);
    expect(approvalExpiresAt('')).toBeNull();
  });

  it('falls back to first-seen + 10 minutes for opaque tokens', () => {
    const t = 'opaque-token-without-payload';
    expect(isApprovalExpired(t)).toBe(false);
    noteApprovalSeen(t, 1_000);
    expect(approvalExpiresAt(t)).toBe(1_000 + APPROVAL_TTL_MS);
    expect(isApprovalExpired(t, 1_000 + APPROVAL_TTL_MS - 1)).toBe(false);
    expect(isApprovalExpired(t, 1_000 + APPROVAL_TTL_MS)).toBe(true);
  });
});
