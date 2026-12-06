import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const { restoreEnvProxyDispatcher } = await import('@/lib/agent/net/safe-fetch');

describe('restoreEnvProxyDispatcher', () => {
  it('reinstalls a proxy-aware dispatcher when Node uses the env proxy', () => {
    const install = vi.fn();
    expect(restoreEnvProxyDispatcher({ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy:8080' }, install)).toBe(true);
    expect(restoreEnvProxyDispatcher({ NODE_USE_ENV_PROXY: '1', http_proxy: 'http://proxy:8080' }, install)).toBe(true);
    expect(install).toHaveBeenCalledTimes(2);
  });

  it('leaves the dispatcher alone without the opt-in or a proxy', () => {
    const install = vi.fn();
    expect(restoreEnvProxyDispatcher({ HTTPS_PROXY: 'http://proxy:8080' }, install)).toBe(false);
    expect(restoreEnvProxyDispatcher({ NODE_USE_ENV_PROXY: '1' }, install)).toBe(false);
    expect(install).not.toHaveBeenCalled();
  });
});
