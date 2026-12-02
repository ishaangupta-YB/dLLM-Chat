#!/usr/bin/env node
// bdrv: in-sandbox browser driver for dLLM Chat (dllm-desktop template, /usr/local/bin/bdrv).
// Usage: bdrv <base64url(JSON command)>. Prints exactly one JSON line, always exits 0.
// Contract: docs/v3/CONTRACTS.md "In-sandbox browser driver". Pure logic lives in logic.mjs.
// Node 22 + playwright-core only. Chrome is launched lazily (detached) and kept running
// between invocations, so tabs, cookies and scroll position persist.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import {
  DOWNLOAD_DIR,
  DOWNLOAD_MAX_BYTES,
  SCREENSHOT_MAX_BYTES,
  SNAPSHOT_CAP,
  buildSnapshot,
  capText,
  checkUrl,
  chromeArgs,
  classifyInspect,
  decodeCommand,
  downloadName,
  domainOf,
  isSensitiveField,
  resultLine,
} from './logic.mjs';

const CDP_PORT = Number(process.env.BDRV_CDP_PORT || 9222);
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;
const ALLOW_LOCAL = process.env.BDRV_ALLOW_LOCAL === '1';
const CHROME_BIN = process.env.BDRV_CHROME || 'google-chrome';
const HARD_TIMEOUT_MS = Number(process.env.BDRV_TIMEOUT_MS || 45_000);
const ACTION_TIMEOUT_MS = 8_000;
const NAV_TIMEOUT_MS = 25_000;

let emitted = false;
function emit(result) {
  if (emitted) return;
  emitted = true;
  process.stdout.write(`${resultLine(result)}\n`);
}
function finish(result) {
  emit(result);
  // Exit without browser.close(): Chrome must keep running for the next command.
  process.stdout.write('', () => process.exit(0));
}

const watchdog = setTimeout(() => finish({ ok: false, error: `driver timed out after ${HARD_TIMEOUT_MS} ms` }), HARD_TIMEOUT_MS);
watchdog.unref();
process.on('uncaughtException', (e) => finish({ ok: false, error: errMessage(e) }));
process.on('unhandledRejection', (e) => finish({ ok: false, error: errMessage(e) }));

function errMessage(e) {
  const msg = e instanceof Error ? e.message : String(e);
  // Playwright messages carry call logs after a newline; keep the first line.
  return msg.split('\n')[0].replace(/\u001b\[[0-9;]*m/g, '').slice(0, 300);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpUp() {
  try {
    const res = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureChrome() {
  if (await cdpUp()) return;
  const child = spawn(CHROME_BIN, chromeArgs(CDP_PORT), {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, DISPLAY: process.env.DISPLAY || ':0' },
  });
  child.on('error', () => {});
  child.unref();
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await sleep(150);
    if (await cdpUp()) return;
  }
  throw new Error('chrome did not start (CDP 127.0.0.1:9222 not reachable)');
}

async function connect() {
  await ensureChrome();
  const browser = await chromium.connectOverCDP(CDP_URL, { timeout: 10_000 });
  const context = browser.contexts()[0];
  if (!context) throw new Error('no browser context');
  try {
    const session = await browser.newBrowserCDPSession();
    await session.send('Browser.setDownloadBehavior', { behavior: 'deny' });
  } catch {
    // Chrome policy DownloadRestrictions=3 in the template is the second layer.
  }
  return { browser, context };
}

const STATE_FILE = path.join(process.env.HOME || '/home/user', '.dllm', 'bdrv-state.json');

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

async function targetIdOf(context, page) {
  let session;
  try {
    session = await context.newCDPSession(page);
    const { targetInfo } = await session.send('Target.getTargetInfo');
    return targetInfo.targetId;
  } catch {
    return '';
  } finally {
    if (session) await session.detach().catch(() => {});
  }
}

/** Remember the driver's active tab (used when several tabs report visible, e.g. several windows). */
async function rememberPage(context, page) {
  try {
    const targetId = await targetIdOf(context, page);
    mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify({ targetId }));
  } catch {
    // best effort
  }
}

/** The tab the user sees: the visible one (the remembered one if several), else the last one, else a new one. */
async function currentPage(context) {
  let pages = context.pages().filter((p) => !p.isClosed());
  if (pages.length === 0) {
    const p = await context.newPage();
    pages = [p];
  }
  const visible = [];
  for (let i = pages.length - 1; i >= 0; i--) {
    try {
      const vis = await Promise.race([
        pages[i].evaluate(() => document.visibilityState === 'visible'),
        sleep(1500).then(() => false),
      ]);
      if (vis) visible.push(pages[i]);
    } catch {
      // page may be crashed or navigating; try the next one
    }
  }
  if (visible.length === 1) return visible[0];
  const candidates = visible.length ? visible : pages;
  const { targetId } = readState();
  if (targetId) {
    for (const p of candidates) {
      if ((await targetIdOf(context, p)) === targetId) return p;
    }
  }
  return visible.length ? visible[0] : pages[pages.length - 1];
}

async function pageInfo(page) {
  let title = '';
  try {
    title = await Promise.race([page.title(), sleep(1500).then(() => '')]);
  } catch {
    title = '';
  }
  return { url: page.url(), title };
}

/**
 * Block top-level and frame document requests that violate the URL policy while
 * an action runs (covers redirects and link clicks). Uses a raw CDP session with
 * Fetch limited to Document requests, so subresources are not slowed down.
 */
async function guardNavigation(context, page) {
  const blocked = [];
  let session;
  try {
    session = await context.newCDPSession(page);
    session.on('Fetch.requestPaused', (ev) => {
      const verdict = checkUrl(ev.request.url, { allowLocal: ALLOW_LOCAL });
      if (verdict.ok || ev.request.url.startsWith('about:')) {
        session.send('Fetch.continueRequest', { requestId: ev.requestId }).catch(() => {});
      } else {
        blocked.push(`${ev.request.url.slice(0, 200)} (${verdict.error})`);
        session.send('Fetch.failRequest', { requestId: ev.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
      }
    });
    await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] });
  } catch {
    session = undefined;
  }
  return {
    blocked,
    async release() {
      if (session) {
        await session.send('Fetch.disable').catch(() => {});
        await session.detach().catch(() => {});
      }
    },
  };
}

async function settle(page, ms = 1500) {
  try {
    await page.waitForLoadState('domcontentloaded', { timeout: ms * 3 });
  } catch {
    // slow pages still return what they have
  }
  try {
    await page.waitForLoadState('networkidle', { timeout: ms });
  } catch {
    // long-polling pages never go idle
  }
}

/** After an action: if a new tab opened, use it; if the page landed on a blocked URL, leave it. */
async function afterAction(context, page, pagesBefore, guard) {
  await sleep(250);
  let target = page;
  const opened = context.pages().filter((p) => !pagesBefore.includes(p) && !p.isClosed());
  if (opened.length) {
    target = opened[opened.length - 1];
    await target.bringToFront().catch(() => {});
    await rememberPage(context, target);
  }
  await settle(target);
  const url = target.url();
  const onErrorPage = url.startsWith('chrome-error://');
  const verdict = checkUrl(url, { allowLocal: ALLOW_LOCAL });
  if (guard.blocked.length || (!verdict.ok && !onErrorPage && url !== 'about:blank')) {
    const error = guard.blocked.length ? `blocked navigation to ${guard.blocked[0]}` : `blocked navigation: ${verdict.error}`;
    // Leave the blocked page: back to where we were, else a blank page.
    let recovered = false;
    if (onErrorPage || !verdict.ok) {
      try {
        await target.goBack({ waitUntil: 'commit', timeout: 5_000 });
        recovered = checkUrl(target.url(), { allowLocal: ALLOW_LOCAL }).ok;
      } catch {
        recovered = false;
      }
      if (!recovered) await target.goto('about:blank').catch(() => {});
    }
    return { page: target, error };
  }
  return { page: target, error: null };
}

function refLocator(page, ref) {
  return page.locator(`[data-dllm-ref="${ref}"]`).first();
}

async function requireRef(page, ref) {
  const loc = refLocator(page, ref);
  if ((await loc.count()) === 0) throw new Error(`ref ${ref} not found on this page; take a new snapshot`);
  return loc;
}

// ---------------------------------------------------------------------------
// In-page collectors (serialised into the page; must be self-contained).

/* eslint-disable */
function collectSnapshot(opts) {
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
    'switch', 'textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'treeitem',
  ]);
  const LANDMARKS = { NAV: 'navigation', MAIN: 'main', HEADER: 'banner', FOOTER: 'contentinfo', ASIDE: 'complementary', FORM: 'form', DIALOG: 'dialog' };
  const LANDMARK_ROLES = new Set(['navigation', 'main', 'banner', 'contentinfo', 'complementary', 'form', 'dialog', 'alertdialog', 'search', 'region', 'menu', 'menubar', 'tablist', 'toolbar']);
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD', 'META', 'LINK', 'IFRAME', 'OBJECT', 'CANVAS', 'VIDEO', 'AUDIO', 'PICTURE', 'MAP']);
  const vh = window.innerHeight;
  const minY = opts.windowed ? -0.25 * vh : -Infinity;
  const maxY = opts.windowed ? opts.below * vh : Infinity;

  let seq = window.__dllmRefSeq || 0;
  document.querySelectorAll('[data-dllm-ref]').forEach((el) => {
    const n = Number(el.getAttribute('data-dllm-ref').slice(1));
    if (n > seq) seq = n;
  });

  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const textOf = (el) => norm(el.innerText !== undefined ? el.innerText : el.textContent).slice(0, 200);

  function visible(el) {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    return true;
  }
  function inWindow(el) {
    if (!opts.windowed) return true;
    const r = el.getBoundingClientRect();
    return r.bottom >= minY && r.top <= maxY;
  }
  function implicitRole(el) {
    const tag = el.tagName;
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : '';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'OPTION') return 'option';
    if (tag === 'INPUT') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'hidden') return '';
      if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'range') return 'slider';
      if (t === 'number') return 'spinbutton';
      if (t === 'search') return 'searchbox';
      if (t === 'file') return 'button';
      return 'textbox';
    }
    if (/^H[1-6]$/.test(tag)) return 'heading';
    if (el.isContentEditable && (!el.parentElement || !el.parentElement.isContentEditable)) return 'textbox';
    return '';
  }
  function roleOf(el) {
    const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    return explicit || implicitRole(el);
  }
  function isInteractive(el, role) {
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.hasAttribute('onclick')) return true;
    if (el.isContentEditable && (!el.parentElement || !el.parentElement.isContentEditable)) return true;
    const ti = el.getAttribute('tabindex');
    if (ti !== null && Number(ti) >= 0 && !['BODY', 'HTML'].includes(el.tagName) && textOf(el)) return true;
    return false;
  }
  function labelledBy(el) {
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    return norm(ids.map((id) => { const t = document.getElementById(id); return t ? t.textContent : ''; }).join(' '));
  }
  function nameOf(el, role) {
    const lb = labelledBy(el);
    if (lb) return lb;
    const aria = norm(el.getAttribute('aria-label'));
    if (aria) return aria;
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (['submit', 'button', 'reset'].includes(t)) return norm(el.value) || (t === 'submit' ? 'Submit' : '');
      if (t === 'image') return norm(el.getAttribute('alt')) || 'Submit';
      if (el.labels && el.labels.length) {
        const l = norm(Array.from(el.labels).map((x) => x.innerText).join(' '));
        if (l) return l;
      }
      return norm(el.getAttribute('title')) || '';
    }
    if (tag === 'IMG') return norm(el.getAttribute('alt'));
    let t = textOf(el);
    if (!t) {
      const img = el.querySelector('img[alt]');
      if (img) t = norm(img.getAttribute('alt'));
    }
    if (!t) {
      const svgTitle = el.querySelector('svg title');
      if (svgTitle) t = norm(svgTitle.textContent);
    }
    if (!t) {
      const inner = el.querySelector('[aria-label], [title]');
      if (inner) t = norm(inner.getAttribute('aria-label') || inner.getAttribute('title'));
    }
    return t || norm(el.getAttribute('title'));
  }
  function stateOf(el, role, node) {
    const ac = el.getAttribute('aria-checked');
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) node.checked = el.indeterminate ? 'mixed' : el.checked;
    else if (ac === 'true') node.checked = true;
    else if (ac === 'mixed') node.checked = 'mixed';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') node.disabled = true;
    const ex = el.getAttribute('aria-expanded');
    if (ex === 'true') node.expanded = true;
    else if (ex === 'false') node.expanded = false;
    if (el.tagName === 'DETAILS') node.expanded = el.open;
    if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current') === 'page' || (el.tagName === 'OPTION' && el.selected)) node.selected = true;
    if (el.required || el.getAttribute('aria-required') === 'true') node.required = true;
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (t === 'password') node.value = el.value ? '••••' : '';
      else if (!['submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file'].includes(t)) node.value = el.value;
      node.placeholder = el.getAttribute('placeholder') || '';
    } else if (tag === 'SELECT') {
      const sel = el.selectedOptions && el.selectedOptions[0];
      node.value = sel ? norm(sel.textContent) : '';
      node.options = Array.from(el.options).slice(0, 25).map((o) => norm(o.textContent)).filter(Boolean);
    } else if (el.isContentEditable) {
      node.value = textOf(el).slice(0, 80);
    }
    if (tag === 'A' && el.href) node.href = el.href;
  }

  const nodes = [];
  let moreBelow = false;
  function walk(root, depth, insideInteractive) {
    const children = root.children || [];
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      if (SKIP.has(el.tagName.toUpperCase())) continue;
      if (el.getAttribute('aria-hidden') === 'true' || el.hidden || el.inert) continue;
      const role = roleOf(el);
      let childDepth = depth;
      let inside = insideInteractive;
      if (role === 'heading') {
        if (visible(el) && inWindow(el)) {
          const name = nameOf(el, role);
          if (name) nodes.push({ depth, role: 'heading', name, level: Number((el.getAttribute('aria-level') || el.tagName.slice(1))) || undefined });
        }
        continue;
      }
      const landmark = el.getAttribute('role') ? (LANDMARK_ROLES.has(role) ? role : '') : (LANDMARKS[el.tagName] || '');
      if (landmark && !(landmark === 'form' && !labelledBy(el) && !el.getAttribute('aria-label') && !el.getAttribute('name'))) {
        if (landmark === 'dialog' && el.tagName === 'DIALOG' && !el.open) continue;
        const name = labelledBy(el) || norm(el.getAttribute('aria-label')) || (landmark === 'form' ? norm(el.getAttribute('name')) : '');
        nodes.push({ depth, role: landmark, name, kind: 'group' });
        childDepth = depth + 1;
      } else if (!insideInteractive && isInteractive(el, role)) {
        if (visible(el)) {
          if (inWindow(el)) {
            let ref = el.getAttribute('data-dllm-ref');
            if (!ref) {
              seq += 1;
              ref = 'e' + seq;
              el.setAttribute('data-dllm-ref', ref);
            }
            const node = { depth, role: role || (el.hasAttribute('onclick') ? 'clickable' : 'generic'), name: nameOf(el, role), ref };
            stateOf(el, role, node);
            nodes.push(node);
          } else if (el.getBoundingClientRect().top > maxY) {
            moreBelow = true;
          }
        }
        // Descendants of a link/button are part of its name; form controls inside still count.
        if (role === 'link' || role === 'button' || role === 'option' || role === 'menuitem' || role === 'tab') inside = true;
        if (role === 'combobox' || role === 'listbox') { if (el.tagName === 'SELECT') continue; }
      }
      if (el.shadowRoot) walk(el.shadowRoot, childDepth, inside);
      walk(el, childDepth, inside);
    }
  }
  walk(document.body || document.documentElement, 0, false);
  window.__dllmRefSeq = seq;
  const se = document.scrollingElement || document.documentElement;
  return {
    nodes,
    moreBelow,
    scrollY: Math.round(window.scrollY),
    scrollHeight: se.scrollHeight,
    viewport: { width: window.innerWidth, height: vh },
  };
}

function collectInspect(el) {
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const fieldOf = (f) => ({
    type: (f.getAttribute('type') || (f.tagName === 'INPUT' ? 'text' : f.tagName.toLowerCase())).toLowerCase(),
    autocomplete: f.getAttribute('autocomplete') || '',
    name: f.getAttribute('name') || '',
    id: f.id || '',
    ariaLabel: f.getAttribute('aria-label') || '',
    placeholder: f.getAttribute('placeholder') || '',
    label: f.labels && f.labels.length ? norm(Array.from(f.labels).map((l) => l.innerText).join(' ')).slice(0, 100) : '',
  });
  const tag = el.tagName.toLowerCase();
  const form = el.form || el.closest('form');
  const fields = form ? Array.from(form.querySelectorAll('input, textarea, select')).slice(0, 100).map(fieldOf) : [];
  const role = el.getAttribute('role') || '';
  const text = norm(el.innerText || el.value || el.getAttribute('aria-label') || '').slice(0, 300);
  return {
    tag,
    role,
    type: tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '',
    buttonType: tag === 'button' ? (el.getAttribute('type') || '').toLowerCase() : '',
    form: Boolean(el.form),
    inForm: Boolean(form),
    formFields: fields,
    field: fieldOf(el),
    text,
    href: el.closest('a[href]') ? el.closest('a[href]').href : '',
    name: norm(el.getAttribute('aria-label') || (el.labels && el.labels[0] ? el.labels[0].innerText : '') || el.getAttribute('placeholder') || text).slice(0, 120),
  };
}
/* eslint-enable */

// ---------------------------------------------------------------------------
// Commands

async function snapshotOf(page) {
  const { url, title } = await pageInfo(page);
  const pageDomain = domainOf(url);
  let data = await page.evaluate(collectSnapshot, { windowed: false, below: 0 });
  let result = buildSnapshot(data.nodes, { url, title, pageDomain });
  if (result.truncated) {
    // Too big for one snapshot: describe the area around the viewport instead.
    for (const below of [3, 2, 1.25]) {
      data = await page.evaluate(collectSnapshot, { windowed: true, below });
      const note = `showing the visible area and ${below} screens below (scrollY=${data.scrollY} of ${data.scrollHeight})`;
      result = buildSnapshot(data.nodes, { url, title, pageDomain, note, moreBelow: data.moreBelow });
      if (result.snapshot.length < SNAPSHOT_CAP - 200 || below === 1.25) break;
    }
  }
  return { url, title, ...result };
}

async function screenshotOf(context, page) {
  const session = await context.newCDPSession(page);
  try {
    const m = await session.send('Page.getLayoutMetrics');
    const vp = m.cssVisualViewport || m.visualViewport;
    const width = Math.max(1, Math.floor(vp.clientWidth));
    const height = Math.max(1, Math.floor(vp.clientHeight));
    const attempts = [
      [Math.min(1, 1280 / width), 70],
      [Math.min(1, 1024 / width), 55],
      [Math.min(1, 800 / width), 45],
      [Math.min(1, 640 / width), 35],
      [Math.min(1, 480 / width), 30],
    ];
    let last;
    for (const [scale, quality] of attempts) {
      const shot = await session.send('Page.captureScreenshot', {
        format: 'jpeg',
        quality,
        captureBeyondViewport: false,
        clip: { x: vp.pageX ?? 0, y: vp.pageY ?? 0, width, height, scale },
      });
      const bytes = Math.floor((shot.data.length * 3) / 4);
      // Fields {data, mime} match workstream 1A's mock and 2B.
      last = { data: shot.data, mime: 'image/jpeg', width: Math.round(width * scale), height: Math.round(height * scale), bytes };
      if (bytes <= SCREENSHOT_MAX_BYTES) return last;
    }
    throw new Error(`screenshot too large (${last ? last.bytes : 0} bytes)`);
  } finally {
    await session.detach().catch(() => {});
  }
}

async function run(cmd) {
  const { browser, context } = await connect();
  void browser;
  let page = await currentPage(context);
  page.setDefaultTimeout(ACTION_TIMEOUT_MS);
  page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);

  const withGuard = async (fn) => {
    const before = context.pages();
    const guard = await guardNavigation(context, page);
    try {
      await fn();
      const after = await afterAction(context, page, before, guard);
      page = after.page;
      if (after.error) return { ok: false, error: after.error, ...(await pageInfo(page)) };
      return { ok: true, ...(await pageInfo(page)) };
    } finally {
      await guard.release();
    }
  };

  switch (cmd.cmd) {
    case 'goto': {
      const verdict = checkUrl(cmd.url, { allowLocal: ALLOW_LOCAL });
      if (!verdict.ok) return { ok: false, error: verdict.error };
      await rememberPage(context, page);
      return withGuard(async () => {
        try {
          await page.goto(verdict.url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        } catch (e) {
          const m = errMessage(e);
          // A blocked redirect surfaces as ERR_BLOCKED_BY_CLIENT; afterAction reports it.
          if (!/ERR_BLOCKED_BY_CLIENT|ERR_ABORTED/.test(m)) throw e;
        }
      });
    }
    case 'snapshot': {
      const snap = await snapshotOf(page);
      return { ok: true, url: snap.url, title: snap.title, snapshot: snap.snapshot, refs: snap.refs, truncated: snap.truncated };
    }
    case 'click': {
      const loc = await requireRef(page, cmd.ref);
      return withGuard(async () => {
        await loc.click({ timeout: ACTION_TIMEOUT_MS });
      });
    }
    case 'type': {
      const loc = await requireRef(page, cmd.ref);
      const raw = await loc.evaluate(collectInspect);
      if (isSensitiveField(raw.field) && cmd.allowSensitive !== true) {
        return { ok: false, error: 'sensitive field (password, payment or one-time code): take over to type this yourself', ...(await pageInfo(page)) };
      }
      return withGuard(async () => {
        await loc.fill(cmd.text, { timeout: ACTION_TIMEOUT_MS });
        if (cmd.submit) await loc.press('Enter');
      });
    }
    case 'select': {
      const loc = await requireRef(page, cmd.ref);
      let selected = [];
      const res = await withGuard(async () => {
        selected = await loc.selectOption(cmd.value, { timeout: ACTION_TIMEOUT_MS });
      });
      return res.ok ? { ...res, selected } : res;
    }
    case 'scroll': {
      const pos = await page.evaluate((dir) => {
        const dy = Math.round(window.innerHeight * 0.8) * (dir === 'down' ? 1 : -1);
        window.scrollBy({ top: dy, behavior: 'instant' });
        const se = document.scrollingElement || document.documentElement;
        return { scrollY: Math.round(window.scrollY), scrollHeight: se.scrollHeight, viewportHeight: window.innerHeight };
      }, cmd.direction);
      await sleep(300);
      return {
        ok: true,
        ...(await pageInfo(page)),
        ...pos,
        atTop: pos.scrollY <= 0,
        atBottom: pos.scrollY + pos.viewportHeight >= pos.scrollHeight - 2,
      };
    }
    case 'back': {
      const before = page.url();
      return withGuard(async () => {
        // 'commit' also resolves for back/forward cache restores, which fire no load events.
        await page.goBack({ waitUntil: 'commit', timeout: 10_000 });
        if (page.url() === before) throw new Error('no previous page in this tab');
      });
    }
    case 'tabs': {
      const pages = context.pages();
      const tabs = [];
      for (let i = 0; i < pages.length; i++) {
        const info = await pageInfo(pages[i]);
        tabs.push({ index: i, url: info.url, title: info.title, active: pages[i] === page });
      }
      return { ok: true, ...(await pageInfo(page)), tabs };
    }
    case 'tab': {
      const pages = context.pages();
      if (cmd.index >= pages.length) return { ok: false, error: `no tab ${cmd.index} (${pages.length} open)` };
      page = pages[cmd.index];
      await page.bringToFront();
      await rememberPage(context, page);
      return { ok: true, ...(await pageInfo(page)) };
    }
    case 'text': {
      const raw = await page.evaluate(() => (document.body ? document.body.innerText : ''));
      const { text, truncated } = capText(raw);
      return { ok: true, ...(await pageInfo(page)), text, truncated };
    }
    case 'screenshot': {
      const shot = await screenshotOf(context, page);
      return { ok: true, ...(await pageInfo(page)), ...shot };
    }
    case 'inspect': {
      const loc = await requireRef(page, cmd.ref);
      const raw = await loc.evaluate(collectInspect);
      const role = (await loc.evaluate((el) => el.getAttribute('role') || '')) || implicitRoleName(raw);
      const info = await pageInfo(page);
      const cls = classifyInspect(raw);
      const result = {
        ok: true,
        ...info,
        role,
        name: raw.name,
        tag: raw.tag,
        sensitive: cls.sensitive,
        isSubmit: cls.isSubmit,
        formHasPassword: cls.formHasPassword,
        formHasPayment: cls.formHasPayment,
        text: raw.text,
        domain: domainOf(info.url),
      };
      if (raw.type) result.inputType = raw.type;
      if (raw.field.autocomplete) result.autocomplete = raw.field.autocomplete;
      if (raw.href) {
        result.href = raw.href;
        result.hrefDomain = domainOf(raw.href);
      }
      return result;
    }
    case 'press': {
      return withGuard(async () => {
        await page.keyboard.press(cmd.key);
      });
    }
    case 'download': {
      // Fetch with the browser context's cookies (works after a login), save to ~/Downloads.
      let target = cmd.url;
      if (cmd.ref) {
        const loc = await requireRef(page, cmd.ref);
        target = await loc.evaluate((el) => el.closest('a')?.href || el.getAttribute('href') || el.getAttribute('src') || '');
        if (!target) return { ok: false, error: 'that element has no link to download' };
      }
      const verdict = checkUrl(target, { allowLocal: ALLOW_LOCAL });
      if (!verdict.ok) return { ok: false, error: verdict.error };
      const res = await context.request.get(verdict.url, { timeout: NAV_TIMEOUT_MS, maxRedirects: 10, failOnStatusCode: false });
      if (!res.ok()) return { ok: false, error: `download failed: HTTP ${res.status()}` };
      const len = Number(res.headers()['content-length'] || 0);
      if (len > DOWNLOAD_MAX_BYTES) return { ok: false, error: 'file is larger than 50 MB' };
      const body = await res.body();
      if (body.length > DOWNLOAD_MAX_BYTES) return { ok: false, error: 'file is larger than 50 MB' };
      const mime = (res.headers()['content-type'] || 'application/octet-stream').split(';')[0].trim().slice(0, 100);
      const base = downloadName(res.headers()['content-disposition'], res.url(), mime);
      mkdirSync(DOWNLOAD_DIR, { recursive: true });
      let name = base;
      for (let i = 1; existsSync(path.join(DOWNLOAD_DIR, name)) && i < 100; i++) name = base.replace(/(\.[^.]+)?$/, `-${i}$1`);
      writeFileSync(path.join(DOWNLOAD_DIR, name), body);
      return { ok: true, path: path.join(DOWNLOAD_DIR, name), name, size: body.length, mime, url: res.url().slice(0, 2048) };
    }
    default:
      return { ok: false, error: `unknown command: ${cmd.cmd}` };
  }
}

function implicitRoleName(raw) {
  const t = raw.tag;
  if (t === 'a') return raw.href ? 'link' : 'generic';
  if (t === 'button') return 'button';
  if (t === 'select') return 'combobox';
  if (t === 'textarea') return 'textbox';
  if (t === 'input') {
    if (['submit', 'button', 'reset', 'image'].includes(raw.type)) return 'button';
    if (raw.type === 'checkbox' || raw.type === 'radio') return raw.type;
    return 'textbox';
  }
  return 'generic';
}

async function main() {
  const decoded = decodeCommand(process.argv[2]);
  if (!decoded.ok) return finish({ ok: false, error: decoded.error });
  try {
    finish(await run(decoded.cmd));
  } catch (e) {
    finish({ ok: false, error: errMessage(e) });
  }
}

main();
