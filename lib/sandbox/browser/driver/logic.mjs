// Pure logic for the in-sandbox browser driver (bdrv). No Playwright, no DOM,
// no I/O: everything here is unit tested (tests/unit/browser-driver-logic.test.ts)
// and shipped next to bdrv.mjs inside the dllm-desktop template (/opt/bdrv).
// Contract: docs/v3/CONTRACTS.md "In-sandbox browser driver".

/** Max characters of a snapshot (~6k tokens at ~4 chars/token). */
export const SNAPSHOT_CAP = 24_000;
/** Max characters returned by the `text` command. */
export const TEXT_CAP = 20_000;
/** Max bytes of the JPEG returned by `screenshot`. */
export const SCREENSHOT_MAX_BYTES = 150 * 1024;
/** Longest accessible name kept in a snapshot line. */
export const NAME_CAP = 80;
/** Longest value / placeholder kept in a snapshot line. */
export const VALUE_CAP = 60;
/** Longest base64url argument accepted (the command JSON is small). */
export const MAX_ARG_LENGTH = 64 * 1024;
/** Longest text the `type` command accepts. */
export const MAX_TYPE_LENGTH = 10_000;

export const COMMANDS = Object.freeze([
  'goto',
  'snapshot',
  'click',
  'type',
  'select',
  'scroll',
  'back',
  'tabs',
  'tab',
  'text',
  'screenshot',
  'inspect',
  'press',
  'download',
]);

/** Largest file the download command saves (bytes). */
export const DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
export const DOWNLOAD_DIR = '/home/user/Downloads';

/** Safe file name from a Content-Disposition header or URL path. */
export function downloadName(disposition, url, mime) {
  let name = '';
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(disposition || '');
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition || '');
  try {
    if (star) name = decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
    else if (plain) name = plain[1].trim();
    else name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
  } catch {
    name = '';
  }
  name = name.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/^[.\s]+/, '').slice(0, 120).trim();
  if (!name) name = 'download';
  if (!/\.[A-Za-z0-9]{1,8}$/.test(name)) {
    const ext = { 'application/pdf': 'pdf', 'text/csv': 'csv', 'application/json': 'json', 'text/plain': 'txt', 'image/png': 'png', 'image/jpeg': 'jpg', 'application/zip': 'zip' }[
      String(mime || '').split(';')[0].trim()
    ];
    if (ext) name += `.${ext}`;
  }
  return name;
}

const REF_RE = /^e[1-9][0-9]{0,6}$/;
// Playwright key names ("Enter", "ArrowDown", "Control+a", "Shift+Tab", "a").
const KEY_RE = /^(?:(?:Control|Shift|Alt|Meta|ControlOrMeta)\+){0,3}(?:[A-Za-z][A-Za-z0-9]{0,19}|[0-9]|[ -~])$/;

/** Encode a command the way callers must (base64url of the JSON). */
export function encodeCommand(cmd) {
  return Buffer.from(JSON.stringify(cmd), 'utf8').toString('base64url');
}

function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Decode and validate the single CLI argument.
 * @returns {{ok: true, cmd: Record<string, unknown>} | {ok: false, error: string}}
 */
export function decodeCommand(arg) {
  if (typeof arg !== 'string' || arg.length === 0) return { ok: false, error: 'missing command argument' };
  if (arg.length > MAX_ARG_LENGTH) return { ok: false, error: 'command argument too long' };
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(arg)) return { ok: false, error: 'command argument is not base64url' };
  let cmd;
  try {
    cmd = JSON.parse(Buffer.from(arg, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'command argument is not valid base64url JSON' };
  }
  return validateCommand(cmd);
}

/** @returns {{ok: true, cmd: Record<string, unknown>} | {ok: false, error: string}} */
export function validateCommand(cmd) {
  if (!isObject(cmd)) return { ok: false, error: 'command must be a JSON object' };
  const name = cmd.cmd;
  if (typeof name !== 'string' || !COMMANDS.includes(name)) {
    return { ok: false, error: `unknown command: ${String(name).slice(0, 40)}` };
  }
  const needRef = () => (typeof cmd.ref === 'string' && REF_RE.test(cmd.ref) ? null : 'ref must look like "e12"');
  let err = null;
  switch (name) {
    case 'goto':
      if (typeof cmd.url !== 'string' || cmd.url.length === 0 || cmd.url.length > 4096) err = 'url must be a string';
      break;
    case 'click':
    case 'inspect':
      err = needRef();
      break;
    case 'type':
      err = needRef();
      if (!err && (typeof cmd.text !== 'string' || cmd.text.length > MAX_TYPE_LENGTH)) err = 'text must be a string';
      if (!err && cmd.submit !== undefined && typeof cmd.submit !== 'boolean') err = 'submit must be a boolean';
      // Set only by the server when it substitutes a caller-declared secret (never by the model).
      if (!err && cmd.allowSensitive !== undefined && typeof cmd.allowSensitive !== 'boolean') err = 'allowSensitive must be a boolean';
      break;
    case 'download':
      if (cmd.url !== undefined && (typeof cmd.url !== 'string' || cmd.url.length === 0 || cmd.url.length > 4096)) err = 'url must be a string';
      if (!err && cmd.ref !== undefined && !(typeof cmd.ref === 'string' && REF_RE.test(cmd.ref))) err = 'ref must look like "e12"';
      if (!err && cmd.url === undefined && cmd.ref === undefined) err = 'download needs a url or a ref';
      break;
    case 'select':
      err = needRef();
      if (!err && (typeof cmd.value !== 'string' || cmd.value.length > 500)) err = 'value must be a string';
      break;
    case 'scroll':
      if (cmd.direction !== 'up' && cmd.direction !== 'down') err = 'direction must be "up" or "down"';
      break;
    case 'tab':
      if (!Number.isInteger(cmd.index) || cmd.index < 0 || cmd.index > 99) err = 'index must be an integer';
      break;
    case 'press':
      if (typeof cmd.key !== 'string' || !KEY_RE.test(cmd.key)) err = 'key must be a key name like "Enter"';
      break;
    default:
      break;
  }
  return err ? { ok: false, error: err } : { ok: true, cmd };
}

// ---------------------------------------------------------------------------
// URL policy

function parseIPv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : null;
}

/** 'loopback' | 'private' | null for an IPv4 address (dotted, already normalised by URL). */
export function classifyIPv4(parts) {
  const [a, b] = parts;
  if (a === 127) return 'loopback';
  if (a === 0) return 'private'; // "this network", 0.0.0.0 reaches local listeners
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 169 && b === 254) return 'private'; // link-local, cloud metadata
  if (a === 100 && b >= 64 && b <= 127) return 'private'; // CGNAT
  if (a === 192 && b === 0 && parts[2] === 0) return 'private'; // IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return 'private'; // benchmarking
  if (a >= 224) return 'private'; // multicast, reserved, broadcast
  return null;
}

function expandIPv6(host) {
  // host comes from URL.hostname, e.g. "[::1]" (brackets included).
  let h = host.replace(/^\[|\]$/g, '').toLowerCase();
  const zone = h.indexOf('%');
  if (zone >= 0) h = h.slice(0, zone);
  // URL serialises IPv4-mapped addresses as hex (::ffff:7f00:1), so no dotted tail here.
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(Math.max(0, fill)).fill('0'), ...tail];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => parseInt(g, 16));
  return nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? nums : null;
}

/** 'loopback' | 'private' | null for an IPv6 address. */
export function classifyIPv6(groups) {
  const allZero = groups.slice(0, 7).every((g) => g === 0);
  if (allZero && groups[7] === 1) return 'loopback';
  if (allZero && groups[7] === 0) return 'private'; // ::
  const first = groups[0];
  if ((first & 0xfe00) === 0xfc00) return 'private'; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return 'private'; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return 'private'; // multicast
  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d)
  if (groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
    const v4 = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff];
    return classifyIPv4(v4) ?? (groups[5] === 0 ? 'private' : null);
  }
  if (first === 0x0064 && groups[1] === 0xff9b) {
    const v4 = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff];
    return classifyIPv4(v4); // NAT64 well-known prefix
  }
  return null;
}

/** 'loopback' | 'private' | null for a URL hostname. */
export function classifyHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/\.$/, '');
  if (host === '') return 'private';
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  if (host.startsWith('[')) {
    const g = expandIPv6(host);
    return g ? classifyIPv6(g) : 'private';
  }
  const v4 = parseIPv4(host);
  if (v4) return classifyIPv4(v4);
  if (
    host === 'metadata.google.internal' ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa') ||
    !host.includes('.')
  ) {
    return 'private';
  }
  return null;
}

/**
 * URL policy for navigation. Only http(s) to public hosts; about:blank allowed.
 * Loopback only with allowLocal (env BDRV_ALLOW_LOCAL=1, local eval pages).
 * @returns {{ok: true, url: string} | {ok: false, error: string}}
 */
export function checkUrl(raw, opts = {}) {
  const allowLocal = Boolean(opts.allowLocal);
  if (typeof raw !== 'string') return { ok: false, error: 'url must be a string' };
  const trimmed = raw.trim();
  if (trimmed === 'about:blank') return { ok: true, url: 'about:blank' };
  let candidate = trimmed;
  // Bare "example.com/path" means https.
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate) && /^[^\s/]+\.[^\s/]+/.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  let u;
  try {
    u = new URL(candidate);
  } catch {
    return { ok: false, error: 'invalid url' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: `blocked url scheme: ${u.protocol}` };
  }
  if (u.username || u.password) return { ok: false, error: 'urls with credentials are blocked' };
  const kind = classifyHost(u.hostname);
  if (kind === 'loopback' && allowLocal) return { ok: true, url: u.href };
  if (kind) return { ok: false, error: `blocked ${kind} host: ${u.hostname}` };
  return { ok: true, url: u.href };
}

/** Hostname without a leading "www.", '' for non-http urls. */
export function domainOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Sensitive field detection (inspect)

const SENSITIVE_AUTOCOMPLETE = new Set(['current-password', 'new-password', 'one-time-code']);
// Matched against normalised hints: camelCase split, "_" and "-" turned into spaces, lower case.
const SENSITIVE_NAME_RE =
  /\b(pass ?(word|wd|code|phrase)?|passwd|pwd|pin|otp|one ?time|2fa|mfa|totp|card ?(number|num|no)?|cc ?(num|number|no|cvc|cvv|exp)?|credit|cvv2?|cvc2?|csc|security ?code|iban|bic|swift|routing|account ?(number|num|no)|sort ?code|ssn|social ?security|tax ?id|tin)\b/;
const PAYMENT_NAME_RE =
  /\b(card ?(number|num|no|holder)?|cc ?(num|number|no|cvc|cvv|exp|name)?|credit|cvv2?|cvc2?|csc|security ?code|exp(iry|iration)?( ?date)?|expir\w*|iban|bic|swift|routing|payment|billing)\b/;

/** Normalise attribute hints so word boundaries work on camelCase and snake_case names. */
export function normalizeHints(s) {
  return String(s ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.[\]:]+/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function fieldHints(f) {
  return normalizeHints(
    [f.name, f.id, f.ariaLabel, f.placeholder, f.label].filter((s) => typeof s === 'string' && s).join(' '),
  );
}

function autocompleteTokens(f) {
  return String(f.autocomplete ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Attributes of a form control as gathered in the page.
 * @typedef {{type?: string, autocomplete?: string, name?: string, id?: string, ariaLabel?: string,
 *            placeholder?: string, label?: string}} FieldFacts
 */
/**
 * Facts about an element gathered in the page by `inspect`.
 * @typedef {{tag?: string, role?: string, type?: string, buttonType?: string, form?: boolean,
 *            inForm?: boolean, formFields?: FieldFacts[], field?: FieldFacts}} InspectFacts
 */

/**
 * A field the agent must never type into (passwords, payment, OTP, national ids).
 * @param {FieldFacts | undefined} f
 */
export function isSensitiveField(f) {
  if (!f) return false;
  const type = String(f.type ?? '').toLowerCase();
  if (type === 'password') return true;
  const ac = autocompleteTokens(f);
  if (ac.some((t) => SENSITIVE_AUTOCOMPLETE.has(t) || t.startsWith('cc-'))) return true;
  // Only text-like controls carry secrets; a "card" checkbox or button is not one.
  if (['checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'file', 'hidden', 'range', 'color'].includes(type)) {
    return false;
  }
  return SENSITIVE_NAME_RE.test(fieldHints(f));
}

/**
 * A payment field (card, cvc, iban, billing).
 * @param {FieldFacts | undefined} f
 */
export function isPaymentField(f) {
  if (!f) return false;
  const type = String(f.type ?? '').toLowerCase();
  if (autocompleteTokens(f).some((t) => t.startsWith('cc-'))) return true;
  if (['checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'file', 'hidden'].includes(type)) return false;
  return PAYMENT_NAME_RE.test(fieldHints(f));
}

/** @param {FieldFacts | undefined} f */
export function isPasswordField(f) {
  if (!f) return false;
  if (String(f.type ?? '').toLowerCase() === 'password') return true;
  return autocompleteTokens(f).some((t) => t === 'current-password' || t === 'new-password');
}

/**
 * Turn the raw facts gathered in the page into the inspect result fields.
 * @param {InspectFacts} raw
 */
export function classifyInspect(raw) {
  const tag = String(raw.tag ?? '').toLowerCase();
  const type = String(raw.type ?? '').toLowerCase();
  const role = String(raw.role ?? '').toLowerCase();
  const fields = Array.isArray(raw.formFields) ? raw.formFields : [];
  const isSubmitInput = tag === 'input' && (type === 'submit' || type === 'image');
  const isButton = tag === 'button' || role === 'button';
  const buttonType = String(raw.buttonType ?? '').toLowerCase();
  const isSubmit =
    isSubmitInput ||
    (tag === 'button' && (buttonType === '' || buttonType === 'submit') && Boolean(raw.form)) ||
    (isButton && Boolean(raw.inForm));
  return {
    sensitive: isSensitiveField(raw.field),
    isSubmit,
    formHasPassword: fields.some(isPasswordField),
    formHasPayment: fields.some(isPaymentField),
  };
}

// ---------------------------------------------------------------------------
// Snapshot formatting

function clip(s, n) {
  const t = String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function quote(s) {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * One snapshot line from a node gathered in the page.
 * node: { depth, role, name?, ref?, level?, value?, placeholder?, checked?, disabled?, expanded?,
 *         selected?, required?, href?, kind?: 'group' }
 * pageDomain: links to the same domain omit the domain to save tokens.
 */
export function formatSnapshotLine(node, pageDomain = '') {
  const indent = '  '.repeat(Math.max(0, Math.min(node.depth ?? 0, 12)));
  let line = `${indent}- ${node.role || 'generic'}`;
  const name = clip(node.name, NAME_CAP);
  if (name) line += ` ${quote(name)}`;
  if (node.level) line += ` [level=${node.level}]`;
  if (node.checked === true) line += ' [checked]';
  if (node.checked === 'mixed') line += ' [mixed]';
  if (node.selected) line += ' [selected]';
  if (node.expanded === true) line += ' [expanded]';
  if (node.expanded === false) line += ' [collapsed]';
  if (node.disabled) line += ' [disabled]';
  if (node.required) line += ' [required]';
  if (node.ref) line += ` [ref=${node.ref}]`;
  const value = clip(node.value, VALUE_CAP);
  if (value) line += ` value=${quote(value)}`;
  const placeholder = clip(node.placeholder, VALUE_CAP);
  if (placeholder && placeholder !== name && !value) line += ` placeholder=${quote(placeholder)}`;
  if (Array.isArray(node.options) && node.options.length) {
    const opts = node.options.slice(0, 15).map((o) => clip(o, 30));
    line += ` options=[${opts.map(quote).join(', ')}${node.options.length > 15 ? ', …' : ''}]`;
  }
  if (node.href) {
    const d = domainOf(node.href);
    if (d && d !== pageDomain) line += ` -> ${d}`;
    if (!name && d) {
      try {
        line += ` path=${quote(clip(new URL(node.href).pathname, 40))}`;
      } catch {
        // href already validated by domainOf
      }
    }
  }
  if (node.kind === 'group') line += ':';
  return line;
}

/**
 * Join lines under a character cap. Never cuts a line in half.
 * @returns {{text: string, truncated: boolean, lines: number}}
 */
export function joinCapped(lines, cap = SNAPSHOT_CAP) {
  const out = [];
  let size = 0;
  for (const line of lines) {
    const add = line.length + (out.length ? 1 : 0);
    if (size + add > cap) return { text: out.join('\n'), truncated: true, lines: out.length };
    out.push(line);
    size += add;
  }
  return { text: out.join('\n'), truncated: false, lines: out.length };
}

/**
 * Build the snapshot text from nodes. Drops landmark/group lines that end up with no children.
 * @returns {{snapshot: string, refs: number, truncated: boolean}}
 */
export function buildSnapshot(nodes, opts = {}) {
  const cap = opts.cap ?? SNAPSHOT_CAP;
  const pageDomain = opts.pageDomain ?? '';
  const kept = [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.kind === 'group') {
      const next = nodes[i + 1];
      if (!next || (next.depth ?? 0) <= (n.depth ?? 0)) continue;
    }
    kept.push(n);
  }
  const header = [];
  if (opts.title !== undefined || opts.url !== undefined) {
    header.push(`# ${clip(opts.title ?? '', 120)} (${clip(opts.url ?? '', 200)})`);
  }
  if (opts.note) header.push(`# ${opts.note}`);
  const lines = [...header, ...kept.map((n) => formatSnapshotLine(n, pageDomain))];
  const tail = opts.moreBelow ? '# more below: scroll down and snapshot again' : '';
  const { text, truncated } = joinCapped(lines, cap - (tail ? tail.length + 1 : 0) - 60);
  let snapshot = text;
  if (truncated) snapshot += '\n# truncated: scroll down and snapshot again for more';
  else if (tail) snapshot += `\n${tail}`;
  const refs = (snapshot.match(/\[ref=e\d+\]/g) ?? []).length;
  return { snapshot, refs, truncated: truncated || Boolean(opts.moreBelow) };
}

/** Collapse whitespace of page text and cap it. */
export function capText(s, cap = TEXT_CAP) {
  const t = String(s ?? '')
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n[\s]*/g, '\n')
    .trim();
  return t.length > cap ? { text: t.slice(0, cap), truncated: true } : { text: t, truncated: false };
}

/** Chrome launch flags (lazy launch by bdrv). */
export function chromeArgs(port = 9222) {
  return [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=/home/user/.chrome',
    '--no-first-run',
    '--no-default-browser-check',
    '--start-maximized',
    // BackForwardCache off: bfcache restores fire no load events, which makes `back` flaky over CDP.
    '--disable-features=Translate,BackForwardCache',
    '--password-store=basic',
    '--hide-crash-restore-bubble',
    '--disable-session-crashed-bubble',
    'about:blank',
  ];
}

/** Serialise a result as exactly one JSON line. */
export function resultLine(result) {
  return JSON.stringify(result).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
