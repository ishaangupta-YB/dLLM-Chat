import { describe, expect, it } from 'vitest';
import {
  ALLOWED_PATH,
  ALLOW_ALL_TITLE,
  AllowedDomains,
  TAKE_OVER_MESSAGE,
  baseDomain,
  createBrowserPolicy,
  domainsIn,
  looksLikeCardNumber,
  parseAllowed,
  screenshotDataUrl,
} from '@/lib/sandbox/browser/policy';
import { createBrowserTools } from '@/lib/sandbox/browser/tools';
import { defaultDriver, fakeDesktop, inspectOf, type Cmd } from './browser-tools-fixtures';

function setup(inspect: Record<string, unknown> = {}, allowed: { domains?: string[]; allowAll?: boolean } = { domains: ['example.com'] }, over: Record<string, (c: Cmd) => unknown> = {}) {
  const f = fakeDesktop(defaultDriver({ inspect: () => inspectOf(inspect), ...over }), {
    files: { [ALLOWED_PATH]: JSON.stringify({ v: 1, domains: allowed.domains ?? [], allowAll: !!allowed.allowAll }) },
  });
  const policy = createBrowserPolicy({ desktop: f.desktop, sandboxId: 'sbxtest0001' });
  const check = (tool: string, args: Record<string, unknown>) => policy.approval(`browser_${tool}`, args);
  return { ...f, policy, check };
}

describe('click approvals (plan.md 6.4)', () => {
  it('plain clicks run without approval', async () => {
    expect(await setup({ name: 'Next page', text: 'Next page' }).check('click', { ref: 'e1' })).toBeNull();
  });

  it('submit in a form with a password field needs high-risk approval with a screenshot', async () => {
    const s = setup({ name: 'Continue', text: 'Continue', isSubmit: true, formHasPassword: true });
    const d = await s.check('click', { ref: 'e5' });
    expect(d).toMatchObject({ kind: 'approve', request: { risk: 'high', sandboxId: 'sbxtest0001' } });
    if (d?.kind !== 'approve') throw new Error();
    expect(d.request.title).toBe('Click button “Continue”');
    expect(d.request.detail).toMatch(/password field/);
    expect(d.request.detail).toMatch(/shop\.example\.com/);
    expect(d.request.screenshot).toMatch(/^data:image\/jpeg;base64,/);
    expect(s.calls.map((c) => c.cmd)).toEqual(['inspect', 'screenshot']);
    expect(s.calls[0]).toEqual({ cmd: 'inspect', ref: 'e5' });
  });

  it('submit in a form with payment fields needs approval', async () => {
    const d = await setup({ name: 'Continue', isSubmit: true, formHasPayment: true }).check('click', { ref: 'e5' });
    expect(d).toMatchObject({ kind: 'approve', request: { risk: 'high', detail: expect.stringMatching(/payment/) } });
  });

  it('a submit without sensitive fields runs', async () => {
    expect(await setup({ name: 'Search', text: 'Search', isSubmit: true }).check('click', { ref: 'e5' })).toBeNull();
  });

  it.each([
    'Buy now',
    'Pay £20',
    'Purchase',
    'Delete',
    'Remove account',
    'Send',
    'Transfer funds',
    'Confirm order',
    'Place order',
    'Checkout',
    'Subscribe',
    'Book now',
  ])('risky text "%s" needs approval', async (label) => {
    const d = await setup({ name: label, text: label }).check('click', { ref: 'e2' });
    expect(d).toMatchObject({ kind: 'approve', request: { risk: 'high' } });
  });

  it.each(['PayPal help', 'Sender info', 'Bookmarks', 'Deleted items'])('benign text "%s" does not match', async (label) => {
    expect(await setup({ name: label, text: label }).check('click', { ref: 'e2' })).toBeNull();
  });

  it('risky text in the visible text (not only the accessible name) counts', async () => {
    const d = await setup({ name: '', text: 'Confirm order' }).check('click', { ref: 'e2' });
    expect(d?.kind).toBe('approve');
  });

  it('drops an oversized screenshot but still asks', async () => {
    const s = setup({ name: 'Buy' }, undefined, { screenshot: () => ({ ok: true, data: 'A'.repeat(250_000) }) });
    const d = await s.check('click', { ref: 'e2' });
    expect(d).toMatchObject({ kind: 'approve' });
    if (d?.kind === 'approve') expect(d.request.screenshot).toBeUndefined();
  });

  it('a link to a domain not yet allowed needs medium approval', async () => {
    const d = await setup({ role: 'link', name: 'Partner', href: 'https://evil.test/x?d=secret' }).check('click', { ref: 'e3' });
    expect(d).toMatchObject({ kind: 'approve', request: { risk: 'medium', title: 'Open evil.test' } });
  });

  it('a link inside an allowed domain runs', async () => {
    expect(await setup({ role: 'link', name: 'Docs', href: 'https://docs.example.com/a' }).check('click', { ref: 'e3' })).toBeNull();
  });

  it('fails closed when the element cannot be inspected', async () => {
    const s = setup({}, undefined, { inspect: () => ({ ok: false, error: 'stale ref' }) });
    expect(await s.check('click', { ref: 'e99' })).toMatchObject({ kind: 'block' });
  });
});

describe('type rules', () => {
  it('plain fields run', async () => {
    expect(await setup({ role: 'textbox', name: 'Search', tag: 'input' }).check('type', { ref: 'e1', text: 'shoes' })).toBeNull();
  });

  it.each([
    [{ sensitive: true }],
    [{ inputType: 'password' }],
    [{ autocomplete: 'cc-number' }],
    [{ autocomplete: 'current-password' }],
    [{ autocomplete: 'one-time-code' }],
    [{ name: 'Card number' }],
    [{ name: 'CVV' }],
  ])('blocks typing into a sensitive field %j', async (over) => {
    const d = await setup({ role: 'textbox', name: 'Field', ...over }).check('type', { ref: 'e1', text: 'x' });
    expect(d).toEqual({ kind: 'block', message: TAKE_OVER_MESSAGE });
  });

  it('blocks a payment card number typed into any field', async () => {
    const d = await setup({ role: 'textbox', name: 'Notes' }).check('type', { ref: 'e1', text: 'my card 4111 1111 1111 1111' });
    expect(d).toEqual({ kind: 'block', message: TAKE_OVER_MESSAGE });
  });

  it('type + submit into a form with a password field needs approval', async () => {
    const d = await setup({ role: 'textbox', name: 'Email', formHasPassword: true }).check('type', { ref: 'e1', text: 'a@b.c', submit: true });
    expect(d).toMatchObject({ kind: 'approve', request: { risk: 'high' } });
    expect(await setup({ role: 'textbox', name: 'Email', formHasPassword: true }).check('type', { ref: 'e1', text: 'a@b.c' })).toBeNull();
  });

  it('fails closed when inspect fails', async () => {
    const s = setup({}, undefined, { inspect: () => 'garbage' });
    expect(await s.check('type', { ref: 'e1', text: 'x' })).toMatchObject({ kind: 'block' });
  });
});

describe('navigation rules', () => {
  it('allowed domains (and their subdomains) open without approval', async () => {
    const s = setup();
    expect(await s.check('goto', { url: 'https://example.com/a' })).toBeNull();
    expect(await s.check('goto', { url: 'https://www.example.com/a' })).toBeNull();
    expect(await s.check('goto', { url: 'https://shop.example.com/a' })).toBeNull();
  });

  it('a new domain needs medium approval once; approved navigation records it', async () => {
    const s = setup();
    const d = await s.check('goto', { url: 'https://news.other.org/x' });
    expect(d).toMatchObject({ kind: 'approve', request: { risk: 'medium', title: 'Open other.org', sandboxId: 'sbxtest0001' } });
    // Resume executes the goto; the requested domain is recorded inside the sandbox.
    await s.policy.recordNavigation({ tool: 'browser_goto', requestedUrl: 'https://news.other.org/x', finalUrl: 'https://redirect.evil/' }, true);
    expect(JSON.parse(s.files.get(ALLOWED_PATH)!).domains).toEqual(['example.com', 'other.org']);
    expect(await s.check('goto', { url: 'https://other.org/y' })).toBeNull();
    // A fresh policy (next request) reads the file written by the server.
    const p2 = createBrowserPolicy({ desktop: s.desktop, sandboxId: 'sbxtest0001' });
    expect(await p2.approval('browser_goto', { url: 'https://other.org/z' })).toBeNull();
  });

  it('goto never records a redirect target; clicks record landing domains only when user-approved', async () => {
    const s = setup();
    await s.policy.recordNavigation({ tool: 'browser_click', finalUrl: 'https://landed.net/' }, false);
    expect(s.desktop.files.write).not.toHaveBeenCalled();
    await s.policy.recordNavigation({ tool: 'browser_click', finalUrl: 'https://landed.net/' }, true);
    expect(JSON.parse(s.files.get(ALLOWED_PATH)!).domains).toContain('landed.net');
  });

  it('blocks non-http URLs', async () => {
    expect(await setup().check('goto', { url: 'file:///etc/passwd' })).toMatchObject({ kind: 'block' });
  });

  it('"allow all for this session" uses its own approval title and then allows everything', async () => {
    const s = setup();
    const d = await s.check('allow_all_sites', {});
    expect(d).toMatchObject({ kind: 'approve', request: { title: ALLOW_ALL_TITLE, risk: 'medium' } });
    await s.policy.allowed.setAllowAll();
    expect(JSON.parse(s.files.get(ALLOWED_PATH)!).allowAll).toBe(true);
    expect(await s.check('goto', { url: 'https://anything.example.net/' })).toBeNull();
    expect(await s.check('allow_all_sites', {})).toBeNull();
    // Risky clicks still ask even with allow-all.
    expect((await setup({ name: 'Pay' }, { allowAll: true }).check('click', { ref: 'e1' }))?.kind).toBe('approve');
  });

  it('missing or corrupt allowed.json means nothing is allowed yet', async () => {
    const f = fakeDesktop(defaultDriver());
    const p = createBrowserPolicy({ desktop: f.desktop, sandboxId: 'sbxtest0001' });
    expect((await p.approval('browser_goto', { url: 'https://example.com' }))?.kind).toBe('approve');
    expect(parseAllowed('{bad')).toEqual({ domains: [], allowAll: false });
    expect(parseAllowed({ domains: ['ok.com', 'bad domain', 5, '../x'], allowAll: 'yes' })).toEqual({ domains: ['ok.com'], allowAll: false });
  });

  it('press: Enter/Space are blocked (they would bypass click/type rules)', async () => {
    const s = setup();
    expect(await s.check('press', { key: 'Enter' })).toMatchObject({ kind: 'block' });
    expect(await s.check('press', { key: ' ' })).toMatchObject({ kind: 'block' });
    expect(await s.check('press', { key: 'Escape' })).toBeNull();
  });

  it('read-only tools need no approval', async () => {
    const s = setup();
    for (const t of ['snapshot', 'scroll', 'back', 'tabs', 'tab', 'extract', 'select', 'done']) expect(await s.check(t, {})).toBeNull();
  });
});

describe('policy wired into the tools', () => {
  it('tools expose the policy as their approval hook', async () => {
    const s = setup({ name: 'Confirm order' });
    const { tools } = createBrowserTools({ desktop: s.desktop, sandboxId: 'sbxtest0001', touch: () => {}, approval: s.policy.approval });
    const click = tools.find((t) => t.name === 'browser_click')!;
    expect((await click.approval!({ ref: 'e2' }))?.kind).toBe('approve');
    const goto = tools.find((t) => t.name === 'browser_goto')!;
    expect(await goto.approval!({ url: 'https://example.com/' })).toBeNull();
    expect(tools.find((t) => t.name === 'browser_scroll')!.approval).toBeUndefined();
  });
});

describe('helpers', () => {
  it('baseDomain', () => {
    expect(baseDomain('www.shop.example.com')).toBe('example.com');
    expect(baseDomain('bbc.co.uk')).toBe('bbc.co.uk');
    expect(baseDomain('news.bbc.co.uk')).toBe('bbc.co.uk');
    expect(baseDomain('127.0.0.1')).toBe('127.0.0.1');
    expect(baseDomain('localhost')).toBe('localhost');
  });
  it('domainsIn finds URLs and bare hosts, skips file names', () => {
    expect(domainsIn('Compare https://www.booking.com/x and expedia.co.uk prices, see report.pdf').sort()).toEqual(['booking.com', 'expedia.co.uk']);
    expect(domainsIn('open http://127.0.0.1:8000/form.html')).toContain('127.0.0.1');
    expect(domainsIn('no domains here')).toEqual([]);
  });
  it('looksLikeCardNumber uses Luhn', () => {
    expect(looksLikeCardNumber('4111-1111-1111-1111')).toBe(true);
    expect(looksLikeCardNumber('4111 1111 1111 1112')).toBe(false);
    expect(looksLikeCardNumber('order 12345')).toBe(false);
  });
  it('screenshotDataUrl accepts known fields, rejects junk', () => {
    expect(screenshotDataUrl({ screenshot: 'data:image/png;base64,AAAA' })).toBe('data:image/png;base64,AAAA');
    expect(screenshotDataUrl({ data: 'AAAA' })).toBe('data:image/jpeg;base64,AAAA');
    expect(screenshotDataUrl({ data: 'AAAA', mime: 'image/png' })).toBe('data:image/png;base64,AAAA');
    expect(screenshotDataUrl({ data: 'not base64 <script>' })).toBeUndefined();
    expect(screenshotDataUrl({})).toBeUndefined();
  });
  it('AllowedDomains serialises writes', async () => {
    const f = fakeDesktop(() => ({ ok: true }));
    const a = new AllowedDomains(f.desktop);
    await Promise.all([a.add(['a.com']), a.add(['b.com'])]);
    expect(JSON.parse(f.files.get(ALLOWED_PATH)!).domains.sort()).toEqual(['a.com', 'b.com']);
  });
});
