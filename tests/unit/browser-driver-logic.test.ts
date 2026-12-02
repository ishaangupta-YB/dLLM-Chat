import { describe, expect, it } from 'vitest';
import {
  SNAPSHOT_CAP,
  buildSnapshot,
  capText,
  checkUrl,
  chromeArgs,
  classifyHost,
  classifyInspect,
  decodeCommand,
  domainOf,
  encodeCommand,
  formatSnapshotLine,
  isPaymentField,
  isSensitiveField,
  joinCapped,
  normalizeHints,
  resultLine,
  validateCommand,
} from '@/lib/sandbox/browser/driver/logic.mjs';

describe('decodeCommand', () => {
  it('round-trips base64url JSON', () => {
    const cmd = { cmd: 'type', ref: 'e12', text: 'héllo "world" $(rm -rf /)', submit: true };
    const arg = encodeCommand(cmd);
    expect(arg).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCommand(arg)).toEqual({ ok: true, cmd });
  });

  it('rejects missing, non-base64url and non-JSON args', () => {
    expect(decodeCommand(undefined).ok).toBe(false);
    expect(decodeCommand('').ok).toBe(false);
    expect(decodeCommand('not base64!').ok).toBe(false);
    expect(decodeCommand(Buffer.from('nope').toString('base64url')).ok).toBe(false);
    expect(decodeCommand('a'.repeat(70_000)).ok).toBe(false);
  });

  it('rejects unknown commands and bad fields', () => {
    expect(decodeCommand(encodeCommand({ cmd: 'eval', js: '1' }))).toMatchObject({ ok: false });
    expect(decodeCommand(encodeCommand([1, 2]))).toMatchObject({ ok: false });
    expect(validateCommand({ cmd: 'click', ref: '12' }).ok).toBe(false);
    expect(validateCommand({ cmd: 'click', ref: 'e0' }).ok).toBe(false);
    expect(validateCommand({ cmd: 'click', ref: 'e1"]' }).ok).toBe(false);
    expect(validateCommand({ cmd: 'click', ref: 'e7' }).ok).toBe(true);
    expect(validateCommand({ cmd: 'type', ref: 'e1' }).ok).toBe(false);
    expect(validateCommand({ cmd: 'type', ref: 'e1', text: 'x', submit: 'yes' }).ok).toBe(false);
    expect(validateCommand({ cmd: 'select', ref: 'e1', value: 'France' }).ok).toBe(true);
    expect(validateCommand({ cmd: 'scroll', direction: 'left' }).ok).toBe(false);
    expect(validateCommand({ cmd: 'scroll', direction: 'down' }).ok).toBe(true);
    expect(validateCommand({ cmd: 'tab', index: 1.5 }).ok).toBe(false);
    expect(validateCommand({ cmd: 'tab', index: 0 }).ok).toBe(true);
    expect(validateCommand({ cmd: 'goto', url: '' }).ok).toBe(false);
    for (const cmd of ['snapshot', 'back', 'tabs', 'text', 'screenshot']) {
      expect(validateCommand({ cmd }).ok).toBe(true);
    }
  });

  it('accepts key names and rejects junk for press', () => {
    for (const key of ['Enter', 'Tab', 'ArrowDown', 'Escape', 'PageDown', 'Control+a', 'Shift+Tab', 'a', '1', '/']) {
      expect(validateCommand({ cmd: 'press', key }).ok, key).toBe(true);
    }
    for (const key of ['', 'Enter; rm -rf /', 'x'.repeat(50), 'Control+Control+Control+Control+a']) {
      expect(validateCommand({ cmd: 'press', key }).ok, key).toBe(false);
    }
  });
});

describe('checkUrl', () => {
  it('allows public http(s) and about:blank', () => {
    expect(checkUrl('https://example.com/a?b=1')).toEqual({ ok: true, url: 'https://example.com/a?b=1' });
    expect(checkUrl('http://news.ycombinator.com')).toMatchObject({ ok: true });
    expect(checkUrl('about:blank')).toEqual({ ok: true, url: 'about:blank' });
    expect(checkUrl('example.com/path')).toEqual({ ok: true, url: 'https://example.com/path' });
    expect(checkUrl('https://8.8.8.8/')).toMatchObject({ ok: true });
    expect(checkUrl('https://[2606:4700::1111]/')).toMatchObject({ ok: true });
  });

  it('blocks dangerous schemes', () => {
    for (const u of [
      'file:///etc/passwd',
      'chrome://settings',
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,<b>x</b>',
      'about:config',
      'view-source:https://example.com',
      'ftp://example.com',
      'ws://example.com',
      'chrome-extension://abc/x.html',
      'blob:https://example.com/uuid',
    ]) {
      expect(checkUrl(u).ok, u).toBe(false);
    }
  });

  it('blocks private, loopback, link-local and metadata hosts', () => {
    for (const u of [
      'http://localhost:3000',
      'http://app.localhost/',
      'http://127.0.0.1:9222/json',
      'http://127.1/',
      'http://2130706433/',
      'http://0x7f000001/',
      'http://0.0.0.0:8080',
      'http://10.0.0.5',
      'http://172.16.0.1',
      'http://172.31.255.255',
      'http://192.168.1.1',
      'http://169.254.169.254/latest/meta-data',
      'http://100.64.0.1',
      'http://[::1]/',
      'http://[::]/',
      'http://[fe80::1]/',
      'http://[fd00::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://metadata.google.internal/',
      'http://printer.local/',
      'http://intranet/',
      'http://224.0.0.1/',
    ]) {
      expect(checkUrl(u).ok, u).toBe(false);
    }
    expect(checkUrl('http://172.32.0.1').ok).toBe(true);
    expect(checkUrl('http://user:pw@example.com').ok).toBe(false);
  });

  it('allows loopback only with allowLocal', () => {
    expect(checkUrl('http://127.0.0.1:8123/form.html', { allowLocal: true })).toMatchObject({ ok: true });
    expect(checkUrl('http://localhost:8123/', { allowLocal: true })).toMatchObject({ ok: true });
    expect(checkUrl('http://[::1]:8123/', { allowLocal: true })).toMatchObject({ ok: true });
    expect(checkUrl('http://10.0.0.1/', { allowLocal: true }).ok).toBe(false);
    expect(checkUrl('http://169.254.169.254/', { allowLocal: true }).ok).toBe(false);
    expect(checkUrl('file:///home/user/form.html', { allowLocal: true }).ok).toBe(false);
  });

  it('classifies hosts', () => {
    expect(classifyHost('example.com')).toBeNull();
    expect(classifyHost('127.0.0.1')).toBe('loopback');
    expect(classifyHost('192.168.0.1')).toBe('private');
    expect(classifyHost('')).toBe('private');
  });
});

describe('domainOf', () => {
  it('strips www and ignores non-http', () => {
    expect(domainOf('https://www.bbc.com/news')).toBe('bbc.com');
    expect(domainOf('https://en.wikipedia.org/wiki/X')).toBe('en.wikipedia.org');
    expect(domainOf('about:blank')).toBe('');
    expect(domainOf('nonsense')).toBe('');
  });
});

describe('sensitive field detection', () => {
  it('flags passwords, payment, one-time codes and national ids', () => {
    expect(isSensitiveField({ type: 'password' })).toBe(true);
    expect(isSensitiveField({ type: 'text', autocomplete: 'cc-number' })).toBe(true);
    expect(isSensitiveField({ type: 'text', autocomplete: 'section-pay billing cc-csc' })).toBe(true);
    expect(isSensitiveField({ type: 'text', autocomplete: 'one-time-code' })).toBe(true);
    expect(isSensitiveField({ type: 'text', autocomplete: 'new-password' })).toBe(true);
    expect(isSensitiveField({ type: 'text', name: 'cardNumber' })).toBe(true);
    expect(isSensitiveField({ type: 'text', name: 'card_number' })).toBe(true);
    expect(isSensitiveField({ type: 'tel', name: 'cvv' })).toBe(true);
    expect(isSensitiveField({ type: 'text', id: 'CVC' })).toBe(true);
    expect(isSensitiveField({ type: 'text', name: 'iban' })).toBe(true);
    expect(isSensitiveField({ type: 'text', name: 'ssn' })).toBe(true);
    expect(isSensitiveField({ type: 'text', name: 'user_password' })).toBe(true);
    expect(isSensitiveField({ type: 'text', placeholder: 'Security code' })).toBe(true);
    expect(isSensitiveField({ type: 'text', label: 'Social Security Number' })).toBe(true);
  });

  it('does not flag ordinary fields', () => {
    expect(isSensitiveField({ type: 'email', name: 'email', autocomplete: 'email' })).toBe(false);
    expect(isSensitiveField({ type: 'text', name: 'q', placeholder: 'Search' })).toBe(false);
    expect(isSensitiveField({ type: 'text', name: 'username', autocomplete: 'username' })).toBe(false);
    expect(isSensitiveField({ type: 'text', name: 'footprint' })).toBe(false);
    expect(isSensitiveField({ type: 'text', name: 'pincode' })).toBe(false);
    expect(isSensitiveField({ type: 'text', name: 'passenger' })).toBe(false);
    expect(isSensitiveField({ type: 'text', name: 'cardigan_size' })).toBe(false);
    expect(isSensitiveField({ type: 'checkbox', name: 'save_card' })).toBe(false);
    expect(isSensitiveField(undefined)).toBe(false);
  });

  it('detects payment fields', () => {
    expect(isPaymentField({ type: 'text', autocomplete: 'cc-exp' })).toBe(true);
    expect(isPaymentField({ type: 'text', name: 'expiryDate' })).toBe(true);
    expect(isPaymentField({ type: 'text', name: 'billing_address' })).toBe(true);
    expect(isPaymentField({ type: 'password', name: 'password' })).toBe(false);
    expect(isPaymentField({ type: 'text', name: 'email' })).toBe(false);
  });

  it('normalises hints', () => {
    expect(normalizeHints('userPassword_field-1')).toBe('user password field 1');
  });
});

describe('classifyInspect', () => {
  const login = [
    { type: 'email', name: 'email' },
    { type: 'password', name: 'pw', autocomplete: 'current-password' },
  ];
  it('flags a submit button in a login form', () => {
    expect(
      classifyInspect({ tag: 'button', role: '', buttonType: '', form: true, inForm: true, formFields: login, field: { type: 'button' } }),
    ).toEqual({ sensitive: false, isSubmit: true, formHasPassword: true, formHasPayment: false });
  });
  it('flags submit inputs and payment forms', () => {
    const res = classifyInspect({
      tag: 'input',
      type: 'submit',
      inForm: true,
      form: true,
      formFields: [{ type: 'text', autocomplete: 'cc-number' }],
      field: { type: 'submit' },
    });
    expect(res).toMatchObject({ isSubmit: true, formHasPayment: true, formHasPassword: false });
  });
  it('treats any button inside a form as submit, and links outside forms as not', () => {
    expect(classifyInspect({ tag: 'div', role: 'button', inForm: true, formFields: [], field: {} }).isSubmit).toBe(true);
    expect(classifyInspect({ tag: 'a', role: '', inForm: false, formFields: [], field: {} }).isSubmit).toBe(false);
  });
  it('marks the password field itself sensitive', () => {
    expect(classifyInspect({ tag: 'input', type: 'password', inForm: true, formFields: login, field: login[1] }).sensitive).toBe(true);
  });
});

describe('snapshot formatting', () => {
  it('formats lines like the contract', () => {
    expect(formatSnapshotLine({ depth: 0, role: 'button', name: 'Search', ref: 'e12' })).toBe('- button "Search" [ref=e12]');
    expect(formatSnapshotLine({ depth: 1, role: 'heading', name: 'Top  stories\n', level: 2 })).toBe(
      '  - heading "Top stories" [level=2]',
    );
    expect(formatSnapshotLine({ depth: 0, role: 'checkbox', name: 'Remember', checked: true, disabled: true, ref: 'e3' })).toBe(
      '- checkbox "Remember" [checked] [disabled] [ref=e3]',
    );
    expect(formatSnapshotLine({ depth: 0, role: 'textbox', name: '', ref: 'e4', placeholder: 'Email' })).toBe(
      '- textbox [ref=e4] placeholder="Email"',
    );
    expect(formatSnapshotLine({ depth: 0, role: 'textbox', name: 'Q', ref: 'e5', value: 'say "hi"' })).toBe(
      '- textbox "Q" [ref=e5] value="say \\"hi\\""',
    );
    expect(formatSnapshotLine({ depth: 0, role: 'navigation', name: 'Main', kind: 'group' })).toBe('- navigation "Main":');
    expect(formatSnapshotLine({ depth: 0, role: 'combobox', ref: 'e9', value: 'France', options: ['Germany', 'France'] })).toBe(
      '- combobox [ref=e9] value="France" options=["Germany", "France"]',
    );
  });

  it('shows link domains only when they differ from the page', () => {
    const link = { depth: 0, role: 'link', name: 'More', ref: 'e1', href: 'https://www.iana.org/x' };
    expect(formatSnapshotLine(link, 'example.com')).toBe('- link "More" [ref=e1] -> iana.org');
    expect(formatSnapshotLine(link, 'iana.org')).toBe('- link "More" [ref=e1]');
  });

  it('gives nameless links their path', () => {
    expect(formatSnapshotLine({ depth: 0, role: 'link', name: '', ref: 'e1', href: 'https://x.com/vote?id=1' }, 'x.com')).toBe(
      '- link [ref=e1] path="/vote"',
    );
  });

  it('clips long names', () => {
    const line = formatSnapshotLine({ depth: 0, role: 'link', name: 'x'.repeat(500), ref: 'e1' });
    expect(line.length).toBeLessThan(120);
    expect(line).toContain('…');
  });

  it('caps by whole lines', () => {
    const r = joinCapped(['aaaa', 'bbbb', 'cccc'], 9);
    expect(r).toEqual({ text: 'aaaa\nbbbb', truncated: true, lines: 2 });
    expect(joinCapped(['a'], 10).truncated).toBe(false);
  });

  it('builds a snapshot, drops empty groups and counts refs', () => {
    const r = buildSnapshot(
      [
        { depth: 0, role: 'banner', kind: 'group' },
        { depth: 0, role: 'navigation', name: 'Main', kind: 'group' },
        { depth: 1, role: 'link', name: 'Home', ref: 'e1' },
        { depth: 0, role: 'main', kind: 'group' },
      ],
      { title: 'T', url: 'https://x.com/' },
    );
    expect(r.snapshot).toBe('# T (https://x.com/)\n- navigation "Main":\n  - link "Home" [ref=e1]');
    expect(r.refs).toBe(1);
    expect(r.truncated).toBe(false);
  });

  it('truncates huge pages under the cap', () => {
    const nodes = Array.from({ length: 5000 }, (_, i) => ({ depth: 0, role: 'link', name: `Story number ${i}`, ref: `e${i + 1}` }));
    const r = buildSnapshot(nodes, { title: 'Big', url: 'https://x.com/' });
    expect(r.truncated).toBe(true);
    expect(r.snapshot.length).toBeLessThanOrEqual(SNAPSHOT_CAP);
    expect(r.snapshot).toMatch(/# truncated/);
    expect(r.refs).toBeGreaterThan(100);
  });

  it('marks windowed snapshots with more content below', () => {
    const r = buildSnapshot([{ depth: 0, role: 'link', name: 'A', ref: 'e1' }], { moreBelow: true, note: 'window' });
    expect(r.truncated).toBe(true);
    expect(r.snapshot).toBe('# window\n- link "A" [ref=e1]\n# more below: scroll down and snapshot again');
  });
});

describe('misc', () => {
  it('caps page text', () => {
    expect(capText('  a \n\n  b\t c  ')).toEqual({ text: 'a\nb c', truncated: false });
    expect(capText('x'.repeat(30), 10)).toEqual({ text: 'x'.repeat(10), truncated: true });
  });

  it('emits one JSON line even with line separators in page text', () => {
    const line = resultLine({ ok: true, text: 'a\u2028b\u2029c\nd' });
    expect(line.split(/\r?\n|\u2028|\u2029/)).toHaveLength(1);
    expect(JSON.parse(line).text).toBe('a\u2028b\u2029c\nd');
  });

  it('launches chrome bound to loopback only', () => {
    const args = chromeArgs();
    expect(args).toContain('--remote-debugging-address=127.0.0.1');
    expect(args).toContain('--remote-debugging-port=9222');
    expect(args).toContain('--user-data-dir=/home/user/.chrome');
  });
});
