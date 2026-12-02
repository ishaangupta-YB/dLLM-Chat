// Live: the MCP browser pieces on a real dllm-desktop sandbox (no model):
// secret placeholders into a real login form, the policy, and browser_download
// with a signed link. Run: npx vitest run --config tests/live/vitest.live.config.ts browser-mcp
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

describe('MCP browser (live)', () => {
  it('logs in with {{placeholders}}, refuses raw passwords, downloads a PDF via a signed link', async () => {
    const { Sandbox } = await import('@e2b/desktop');
    const { createBrowserTools, runDriver } = await import('@/lib/sandbox/browser/tools');
    const { createBrowserPolicy } = await import('@/lib/sandbox/browser/policy');
    const { mcpPolicy, makeRedactor } = await import('@/lib/mcp-server/browser');
    const desktop = await Sandbox.create('dllm-desktop', { apiKey: process.env.SANDBOX_KEY!, timeoutMs: 6 * 60_000, metadata: { app: 'dllm-chat-live-test' } });
    try {
      const secrets = { username: 'tomsmith', password: 'SuperSecretPassword!' };
      const base = createBrowserPolicy({ desktop: desktop as never, sandboxId: desktop.sandboxId });
      await base.allowed.setAllowAll();
      const policy = mcpPolicy(base, desktop as never, { secrets, allowRisky: false });
      const { tools, state } = createBrowserTools({ desktop: desktop as never, sandboxId: desktop.sandboxId, touch: () => {}, approval: policy.approval, secrets, downloads: true });
      const t = Object.fromEntries(tools.map((x) => [x.name, x]));
      const ctx = { signal: new AbortController().signal, emit: () => {}, pause: () => {} };
      const redact = makeRedactor(secrets);
      const call = async (name: string, args: Record<string, unknown>) => {
        const tool = t[name];
        const d = tool.approval ? await tool.approval(args) : null;
        if (d) return `POLICY ${d.kind}: ${d.kind === 'block' ? d.message : d.request.title}`;
        return redact((await tool.execute(args, ctx)).content);
      };
      const nav = await call('browser_goto', { url: 'https://the-internet.herokuapp.com/login' });
      const ref = (label: RegExp, text: string) => text.split('\n').find((l) => label.test(l))?.match(/\[ref=(e\d+)\]/)?.[1];
      const user = ref(/textbox "Username"/i, nav);
      const pass = ref(/textbox "Password"/i, nav);
      console.log('refs', user, pass);
      expect(user && pass).toBeTruthy();

      // A raw (undeclared) password is refused by the policy/driver.
      const raw = await call('browser_type', { ref: pass, text: 'SomethingElse1!' });
      console.log('raw password ->', raw.split('\n')[0]);
      expect(raw).toMatch(/POLICY block|failed|sensitive/i);

      expect(await call('browser_type', { ref: user, text: '{{username}}' })).toMatch(/\[type/);
      const typed = await call('browser_type', { ref: pass, text: '{{password}}', submit: true });
      console.log('after login ->', typed.split('\n').slice(0, 3).join(' | '));
      const page = await runDriver(desktop as never, { cmd: 'text' });
      expect(String((page as Record<string, unknown>).text)).toMatch(/You logged into a secure area/);
      expect(typed).not.toContain('SuperSecretPassword!');

      const dl = await call('browser_download', { url: 'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf' });
      console.log('download ->', dl);
      expect(dl).toMatch(/saved .*\.pdf/);
      const f = state.downloads[0];
      const url = await desktop.downloadUrl(f.path, { useSignatureExpiration: 300, user: 'user' });
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      const head = Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString();
      console.log('signed link', res.status, head, f);
      expect(res.status).toBe(200);
      expect(head).toBe('%PDF-');
      const unsigned = await fetch(url.split('&signature')[0], { signal: AbortSignal.timeout(20_000) });
      console.log('unsigned', unsigned.status);
      expect(unsigned.status).toBeGreaterThanOrEqual(400);
    } finally {
      await desktop.kill().catch(() => {});
    }
  }, 300_000);
});
