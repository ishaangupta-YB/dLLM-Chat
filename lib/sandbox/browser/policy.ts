// Approval policy for the browser subagent (plan.md 6.4), enforced in code via
// AgentTool.approval. Pages are untrusted, so the rules key off what the
// driver reports about the real DOM element (`inspect`), not the model's words.
//
//   click a risky control           -> approve (high, screenshot, exact target)
//   type into a sensitive field     -> block ("Take over to type this yourself.")
//   open a domain not yet allowed   -> approve once per domain (medium)
//   allow_all_sites                 -> approve (medium), then every domain is allowed
//
// Allowed-domain state lives inside the desktop sandbox at ALLOWED_PATH and is
// written only by the server through desktop.files.write. The model has no
// file tools on the desktop and the driver denies downloads, so it cannot
// edit that file. Uploads are not offered at all.
import type { ApprovalDecision } from '@/lib/agent/types';
import { APPROVAL_SCREENSHOT_MAX_CHARS } from '@/lib/chat/protocol';
import {
  ALLOWED_KEYS,
  BROWSER_TOOL_PREFIX,
  asInspect,
  normalizeUrl,
  runDriver,
  str,
  type BrowserApprovalHook,
  type DesktopLike,
  type InspectInfo,
} from './tools';

export const ALLOWED_PATH = '/home/user/.dllm/allowed.json';
export const ALLOW_ALL_TITLE = 'Allow all sites for this session';
export const TAKE_OVER_MESSAGE = 'Take over to type this yourself.';
const MAX_DOMAINS = 200;

/** Button/link text that means money, deletion, sending or committing (plan.md 6.4). */
export const RISKY_TEXT =
  /\b(buy|pay|purchase|delete|remove account|send|transfer|confirm order|place order|checkout|check out|subscribe|book now)\b/i;
const SENSITIVE_NAME = /\b(password|passcode|pass code|pin code|cvv|cvc|csc|security code|card number|credit card|iban|ssn|social security)\b/i;
const SENSITIVE_AUTOCOMPLETE = /^(cc-|current-password|new-password|one-time-code)/;
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu', 'ne', 'or', 'go']);
const NOT_TLDS = new Set(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'txt', 'md', 'js', 'ts', 'tsx', 'json', 'html', 'htm', 'csv', 'zip', 'py', 'exe', 'doc', 'docx', 'xlsx', 'pptx', 'svg', 'css']);

/** Lowercase host without a leading www. (null for invalid URLs). */
export function hostOf(url: string): string | null {
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h ? h.replace(/^www\./, '') : null;
  } catch {
    return null;
  }
}

/** Registrable-ish domain: last two labels (three for co.uk-style), IPs as is. */
export function baseDomain(host: string): string {
  const h = host.toLowerCase().replace(/^www\./, '');
  if (/^[\d.]+$/.test(h) || h.includes(':')) return h;
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const tld = parts[parts.length - 1];
  const sld = parts[parts.length - 2];
  const n = tld.length === 2 && SECOND_LEVEL.has(sld) ? 3 : 2;
  return parts.slice(-n).join('.');
}

/** Domains mentioned in free text (URLs or bare host names), as base domains. */
export function domainsIn(text: string): string[] {
  const out = new Set<string>();
  const re = /\b(?:https?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24}))(?![a-z0-9-])/gi;
  for (const m of String(text).slice(0, 20_000).matchAll(re)) {
    const tld = m[2].toLowerCase();
    if (NOT_TLDS.has(tld)) continue;
    out.add(baseDomain(m[1]));
    if (out.size >= 20) break;
  }
  // IPv4 / localhost URLs (local eval pages).
  for (const m of String(text).slice(0, 20_000).matchAll(/\bhttps?:\/\/(localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?/gi)) {
    out.add(m[1].toLowerCase());
  }
  return [...out];
}

export interface AllowedState {
  domains: string[];
  allowAll: boolean;
}

/** Validate the file content (it lives in the sandbox, so treat it as untrusted). */
export function parseAllowed(raw: unknown): AllowedState {
  let v: unknown = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      v = null;
    }
  }
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const domains = Array.isArray(o.domains)
    ? [...new Set(o.domains.filter((d): d is string => typeof d === 'string' && d.length <= 253 && DOMAIN_RE.test(d)))].slice(0, MAX_DOMAINS)
    : [];
  return { domains, allowAll: o.allowAll === true };
}

/** Allowed-domain store backed by ALLOWED_PATH inside the desktop sandbox. */
export class AllowedDomains {
  private state: AllowedState | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private desktop: DesktopLike) {}

  private loading: Promise<AllowedState> | null = null;

  load(): Promise<AllowedState> {
    if (!this.loading) {
      this.loading = this.desktop.files
        .read(ALLOWED_PATH)
        .catch(() => null) // first run: no file yet
        .then((raw) => (this.state = parseAllowed(raw)));
    }
    return this.loading;
  }

  async isAllowed(url: string): Promise<boolean> {
    const s = await this.load();
    if (s.allowAll) return true;
    const host = hostOf(url);
    if (!host) return false;
    return s.domains.some((d) => host === d || host.endsWith(`.${d}`));
  }

  async add(domains: string[]): Promise<void> {
    const s = await this.load();
    const fresh = domains.map((d) => d.toLowerCase()).filter((d) => DOMAIN_RE.test(d) && !s.domains.includes(d));
    if (!fresh.length) return;
    s.domains = [...s.domains, ...fresh].slice(-MAX_DOMAINS);
    await this.save();
  }

  async setAllowAll(): Promise<void> {
    const s = await this.load();
    if (s.allowAll) return;
    s.allowAll = true;
    await this.save();
  }

  private save(): Promise<void> {
    const body = JSON.stringify({ v: 1, ...this.state });
    this.writing = this.writing.then(
      () => this.desktop.files.write(ALLOWED_PATH, body).then(() => undefined),
      () => this.desktop.files.write(ALLOWED_PATH, body).then(() => undefined),
    );
    return this.writing;
  }
}

export function isSensitiveField(i: InspectInfo): boolean {
  if (i.sensitive) return true;
  if (i.inputType === 'password') return true;
  if (i.autocomplete && SENSITIVE_AUTOCOMPLETE.test(i.autocomplete)) return true;
  return SENSITIVE_NAME.test(i.name);
}

/** 13-19 digits (spaces/dashes allowed) passing Luhn: looks like a payment card. */
export function looksLikeCardNumber(text: string): boolean {
  for (const m of text.matchAll(/(?:\d[ -]?){12,18}\d/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19) continue;
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
      let d = Number(digits[digits.length - 1 - i]);
      if (i % 2 === 1) {
        d *= 2;
        if (d > 9) d -= 9;
      }
      sum += d;
    }
    if (sum % 10 === 0) return true;
  }
  return false;
}

/** Why a click on this element needs approval, or null. */
export function riskyClickReason(i: InspectInfo): string | null {
  if (i.isSubmit && i.formHasPassword) return 'submits a form with a password field';
  if (i.isSubmit && i.formHasPayment) return 'submits a form with payment fields';
  const m = `${i.name} ${i.text}`.match(RISKY_TEXT);
  if (m) return `looks like a “${m[1].toLowerCase()}” action`;
  return null;
}

function describe(i: InspectInfo): string {
  const label = i.name || i.text || '(no label)';
  return `${i.role || i.tag || 'element'} “${label.slice(0, 120)}”`;
}

/** Extract a data URL from the driver's screenshot result (field name tolerant), capped. */
export function screenshotDataUrl(r: Record<string, unknown>): string | undefined {
  const raw = [r.screenshot, r.data, r.image, r.base64, r.jpeg].find((v) => typeof v === 'string' && v.length > 0) as string | undefined;
  if (!raw) return undefined;
  const mime = [r.mime, r.mimeType].find((m) => typeof m === 'string' && /^image\/(jpeg|png|webp)$/.test(m)) as string | undefined;
  const url = raw.startsWith('data:image/') ? raw : `data:${mime ?? 'image/jpeg'};base64,${raw}`;
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(url)) return undefined;
  return url.length <= APPROVAL_SCREENSHOT_MAX_CHARS ? url : undefined;
}

export interface BrowserPolicyOptions {
  desktop: DesktopLike;
  sandboxId: string;
  allowed?: AllowedDomains;
  timeoutMs?: number;
}

export interface BrowserPolicy {
  approval: BrowserApprovalHook;
  allowed: AllowedDomains;
  /**
   * Record a navigation that happened. goto records the requested domain
   * (never a redirect target). Clicks/submits record the landing domain only
   * when the user approved that exact action (resume).
   */
  recordNavigation: (info: { tool: string; requestedUrl?: string; finalUrl?: string }, approvedByUser: boolean) => Promise<void>;
}

export function createBrowserPolicy(opts: BrowserPolicyOptions): BrowserPolicy {
  const { desktop, sandboxId } = opts;
  const allowed = opts.allowed ?? new AllowedDomains(desktop);
  const t = (n: string) => `${BROWSER_TOOL_PREFIX}${n}`;

  const inspect = async (ref: string) => asInspect(await runDriver(desktop, { cmd: 'inspect', ref }, opts.timeoutMs));
  const screenshot = async () => {
    const r = await runDriver(desktop, { cmd: 'screenshot' }, opts.timeoutMs);
    return r.ok ? screenshotDataUrl(r as Record<string, unknown>) : undefined;
  };
  const openDomain = (url: string, why: string): ApprovalDecision => {
    const domain = baseDomain(hostOf(url) ?? url);
    return {
      kind: 'approve',
      request: {
        title: `Open ${domain}`,
        detail: `${why} ${url.slice(0, 500)}\n${domain} was not part of your task. Approving allows ${domain} for the rest of this browser session.`,
        risk: 'medium',
        sandboxId,
      },
    };
  };
  const cannotCheck: ApprovalDecision = {
    kind: 'block',
    message: 'Could not check this element. Take a fresh snapshot and use a current ref.',
  };

  const approval: BrowserApprovalHook = async (tool, args) => {
    switch (tool) {
      case t('goto'): {
        const url = normalizeUrl(args.url);
        if (!url) return { kind: 'block', message: 'Only http(s) URLs can be opened.' };
        if (await allowed.isAllowed(url)) return null;
        return openDomain(url, 'The browser wants to open');
      }
      case t('click'): {
        const info = await inspect(str(args.ref, 24));
        if (!info) return cannotCheck;
        const reason = riskyClickReason(info);
        if (reason) {
          return {
            kind: 'approve',
            request: {
              title: `Click ${describe(info)}`.slice(0, 160),
              detail: `The browser wants to click ${describe(info)} on ${info.domain || 'this page'}. It ${reason}.${
                info.href ? `\nTarget: ${info.href.slice(0, 500)}` : ''
              }`,
              risk: 'high',
              screenshot: await screenshot(),
              sandboxId,
            },
          };
        }
        if (info.href) {
          const href = normalizeUrl(info.href);
          if (href && /^https?:/i.test(info.href) && !(await allowed.isAllowed(href))) {
            return openDomain(href, `The browser wants to follow ${describe(info)} to`);
          }
        }
        return null;
      }
      case t('type'): {
        const info = await inspect(str(args.ref, 24));
        if (!info) return cannotCheck;
        if (isSensitiveField(info)) return { kind: 'block', message: TAKE_OVER_MESSAGE };
        if (typeof args.text === 'string' && looksLikeCardNumber(args.text)) return { kind: 'block', message: TAKE_OVER_MESSAGE };
        if (args.submit === true && (info.formHasPassword || info.formHasPayment)) {
          return {
            kind: 'approve',
            request: {
              title: `Submit the form on ${info.domain || 'this page'}`.slice(0, 160),
              detail: `The browser wants to type into ${describe(info)} and press Enter, which submits a form with ${
                info.formHasPassword ? 'a password field' : 'payment fields'
              } on ${info.domain || 'this page'}.`,
              risk: 'high',
              screenshot: await screenshot(),
              sandboxId,
            },
          };
        }
        return null;
      }
      case t('press'): {
        const key = str(args.key, 20);
        if (!(ALLOWED_KEYS as readonly string[]).includes(key)) {
          return { kind: 'block', message: 'That key is not allowed. Use type with submit:true or click the button.' };
        }
        return null;
      }
      case t('allow_all_sites'): {
        if ((await allowed.load()).allowAll) return null;
        return {
          kind: 'approve',
          request: {
            title: ALLOW_ALL_TITLE,
            detail: 'The browser wants to open any website for the rest of this session without asking again. Risky actions (payments, deleting, sending) still ask.',
            risk: 'medium',
            sandboxId,
          },
        };
      }
      default:
        return null;
    }
  };

  const recordNavigation: BrowserPolicy['recordNavigation'] = async (info, approvedByUser) => {
    const domains: string[] = [];
    if (info.tool === t('goto') && info.requestedUrl) {
      const h = hostOf(info.requestedUrl);
      if (h) domains.push(baseDomain(h));
    } else if (approvedByUser && info.finalUrl) {
      const h = hostOf(info.finalUrl);
      if (h) domains.push(baseDomain(h));
    }
    if (domains.length) await allowed.add(domains);
  };

  return { approval, allowed, recordNavigation };
}
