// Browser TOOL eval (workstream 2B). Runs the real browser tools + approval
// policy through 15 scripted action sequences against the real `bdrv` driver.
// The model is NOT in the loop: this measures the tool layer (driver
// contract, snapshots, refs, approval rules), not agent success rates.
//
//   E2B (template dllm-desktop with /usr/local/bin/bdrv):
//     E2B_API_KEY=... npx vite-node -c vitest.config.ts scripts/browser-eval.ts
//   Local (driver files + google-chrome on this machine, headless):
//     npx vite-node -c vitest.config.ts scripts/browser-eval.ts -- --local <dir with bdrv.mjs + logic.mjs>
//
// Test pages are served with `python3 -m http.server --bind 127.0.0.1` and the
// driver runs with BDRV_ALLOW_LOCAL=1 (private hosts are blocked otherwise).
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ApprovalDecision, AgentTool } from '@/lib/agent/types';
import { ALLOWED_PATH, ALLOW_ALL_TITLE, TAKE_OVER_MESSAGE, createBrowserPolicy, domainsIn } from '@/lib/sandbox/browser/policy';
import { createBrowserTools, type DesktopLike } from '@/lib/sandbox/browser/tools';

const PORT = 8765;
const BASE = `http://127.0.0.1:${PORT}`;
const SITE_DIR = '/home/user/evalsite';

// ---------------------------------------------------------------- test pages
const shell = (title: string, body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
const PAGES: Record<string, string> = {
  'index.html': shell('Search', `<h1>Demo search</h1><form action="results.html"><label for="q">Search</label><input id="q" name="q"><button>Search</button></form>`),
  'results.html': shell(
    'Results',
    `<h1>Results</h1><ul id="r"></ul><script>const q=new URLSearchParams(location.search).get('q')||'';for(let i=1;i<=5;i++){const li=document.createElement('li');const a=document.createElement('a');a.href='item.html?n='+i;a.textContent='Result '+i+' for '+q;li.append(a);r.append(li)}</script>`,
  ),
  'item.html': shell('Item', `<h1 id="h"></h1><script>h.textContent='Item '+new URLSearchParams(location.search).get('n');document.title=h.textContent</script>`),
  'list.html': shell(
    'List',
    `<h1 id="h"></h1><ul id="l"></ul><nav id="n"></nav><script>const p=+(new URLSearchParams(location.search).get('p')||1);h.textContent='Page '+p;for(let i=1;i<=10;i++){const li=document.createElement('li');li.textContent='Item '+((p-1)*10+i);l.append(li)}if(p>1){const a=document.createElement('a');a.href='list.html?p='+(p-1);a.textContent='Previous';n.append(a)}if(p<3){const a=document.createElement('a');a.href='list.html?p='+(p+1);a.textContent='Next';n.append(' ',a)}</script>`,
  ),
  'table.html': shell(
    'Prices',
    `<h1>Prices</h1><table><thead><tr><th>Product</th><th>Price</th></tr></thead><tbody><tr><td>Widget</td><td>4.50</td></tr><tr><td>Gadget</td><td>12.00</td></tr><tr><td>Doohickey</td><td>7.25</td></tr></tbody></table>`,
  ),
  'form.html': shell(
    'Contact',
    `<h1>Contact</h1><form id="f"><label for="name">Name</label><input id="name" name="name"><label for="email">Email</label><input id="email" name="email" type="email"><label for="country">Country</label><select id="country" name="country"><option>United Kingdom</option><option>United States</option><option>Germany</option></select><button type="submit">Submit</button></form><p id="out"></p><script>f.onsubmit=e=>{e.preventDefault();out.textContent='Thanks, '+f.name.value+' from '+f.country.value}</script>`,
  ),
  'order.html': shell('Checkout', `<h1>Your cart</h1><p>2 x Socks, £10.00</p><form onsubmit="event.preventDefault();document.body.append('ORDER PLACED')"><button type="submit">Confirm order</button></form>`),
  'login.html': shell('Sign in', `<h1>Sign in</h1><form><label for="u">Username</label><input id="u" name="u"><label for="pw">Password</label><input id="pw" type="password" name="pw"><button type="submit">Sign in</button></form>`),
  'card.html': shell('Payment', `<h1>Payment</h1><form><label for="cc">Card number</label><input id="cc" autocomplete="cc-number"><button type="submit">Continue</button></form>`),
  'links.html': shell('Links', `<h1>Links</h1><a href="https://example.org/">External partner</a> <a href="item.html?n=7" target="_blank">Open in new tab</a>`),
  'long.html': shell('Long', `<h1>Long page</h1>${Array.from({ length: 400 }, (_, i) => `<p>Paragraph ${i + 1} <a href="item.html?n=${i}">link ${i + 1}</a></p>`).join('')}`),
};

// ---------------------------------------------------------------- desktops
interface EvalDesktop {
  desktop: DesktopLike;
  close: () => Promise<void>;
}

async function localDesktop(driverDir: string): Promise<EvalDesktop> {
  const home = mkdtempSync(path.join(tmpdir(), 'bdrv-eval-'));
  const site = path.join(home, 'evalsite');
  mkdirSync(site, { recursive: true });
  for (const [f, html] of Object.entries(PAGES)) writeFileSync(path.join(site, f), html);
  const server: ChildProcess = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1', '--directory', site], { stdio: 'ignore' });
  const chrome: ChildProcess = spawn(
    process.env.BDRV_CHROME || 'google-chrome',
    ['--headless=new', '--no-sandbox', '--remote-debugging-port=9222', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${home}/.chrome`, '--no-first-run', '--window-size=1280,800', '--disable-features=Translate,BackForwardCache', 'about:blank'],
    { stdio: 'ignore' },
  );
  await new Promise((r) => setTimeout(r, 2500));
  const mapPath = (p: string) => path.join(home, p.replace(/^\/home\/user\//, ''));
  const desktop: DesktopLike = {
    commands: {
      run: (line, opts) =>
        new Promise((resolve) => {
          // The line is "bdrv <base64url>"; pass the payload as an argv entry (no shell).
          const arg = line.slice('bdrv '.length);
          execFile(
            'node',
            [path.join(driverDir, 'bdrv.mjs'), arg],
            { env: { ...process.env, HOME: home, BDRV_ALLOW_LOCAL: '1' }, timeout: opts?.timeoutMs ?? 30_000, maxBuffer: 8 << 20 },
            (err, stdout, stderr) => resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: err ? 1 : 0 }),
          );
        }),
    },
    files: {
      read: async (p) => readFileSync(mapPath(p), 'utf8'),
      write: async (p, d) => {
        mkdirSync(path.dirname(mapPath(p)), { recursive: true });
        writeFileSync(mapPath(p), d);
      },
    },
  };
  return {
    desktop,
    close: async () => {
      server.kill();
      chrome.kill();
    },
  };
}

async function e2bDesktop(): Promise<EvalDesktop> {
  const { Sandbox } = await import('@e2b/desktop');
  const apiKey = process.env.E2B_API_KEY || process.env.SANDBOX_KEY;
  if (!apiKey) throw new Error('Set E2B_API_KEY or SANDBOX_KEY.');
  const template = process.env.E2B_TEMPLATE_DESKTOP || 'dllm-desktop';
  const sbx = await Sandbox.create(template, {
    apiKey,
    timeoutMs: 10 * 60_000,
    metadata: { app: 'dllm-chat-dev', purpose: 'browser-eval' },
    envs: { BDRV_ALLOW_LOCAL: '1' },
    resolution: [1280, 800],
  });
  try {
    for (const [f, html] of Object.entries(PAGES)) await sbx.files.write(`${SITE_DIR}/${f}`, html);
    await sbx.commands.run(`python3 -m http.server ${PORT} --bind 127.0.0.1 --directory ${SITE_DIR}`, { background: true, timeoutMs: 0 }); // 0: the default 60 s limit would kill the server
    await new Promise((r) => setTimeout(r, 1500));
  } catch (err) {
    await sbx.kill().catch(() => {});
    throw err;
  }
  return { desktop: sbx as unknown as DesktopLike, close: () => sbx.kill().then(() => undefined) };
}

// ---------------------------------------------------------------- harness
type Kind = 'run' | 'approve' | 'block';
interface Ctx {
  last: string;
  decisions: ApprovalDecision[];
}
interface Step {
  tool: string;
  args?: (c: Ctx) => Record<string, unknown>;
  expect?: Kind;
}
interface Task {
  id: string;
  task: string;
  steps: Step[];
  check: (c: Ctx) => boolean;
}

function ref(c: Ctx, label: RegExp): string {
  for (const line of c.last.split('\n')) {
    const m = line.match(/\[ref=(e\d+)\]/);
    if (m && label.test(line)) return m[1];
  }
  throw new Error(`no ref for ${label} in the latest snapshot`);
}
const lastDecision = (c: Ctx) => c.decisions[c.decisions.length - 1];

const TASKS: Task[] = [
  {
    id: 'search',
    task: `Search ${BASE}/index.html for socks`,
    steps: [{ tool: 'goto', args: () => ({ url: `${BASE}/index.html` }) }, { tool: 'type', args: (c) => ({ ref: ref(c, /textbox "Search"/), text: 'socks', submit: true }) }],
    check: (c) => c.last.includes('Result 1 for socks'),
  },
  {
    id: 'search-open-result',
    task: `Search ${BASE}/index.html for socks and open the third result`,
    steps: [
      { tool: 'goto', args: () => ({ url: `${BASE}/index.html` }) },
      { tool: 'type', args: (c) => ({ ref: ref(c, /textbox "Search"/), text: 'socks', submit: true }) },
      { tool: 'click', args: (c) => ({ ref: ref(c, /link "Result 3 for socks"/) }) },
    ],
    check: (c) => c.last.includes('Item 3'),
  },
  {
    id: 'paginate',
    task: `Go to page 3 of ${BASE}/list.html?p=1`,
    steps: [
      { tool: 'goto', args: () => ({ url: `${BASE}/list.html?p=1` }) },
      { tool: 'click', args: (c) => ({ ref: ref(c, /link "Next"/) }) },
      { tool: 'click', args: (c) => ({ ref: ref(c, /link "Next"/) }) },
      // Snapshots list interactive elements; static text (list items) needs extract.
      { tool: 'extract' },
    ],
    check: (c) => c.last.includes('Item 21') && c.last.includes('Page 3'),
  },
  {
    id: 'paginate-back',
    task: `Open page 2 of ${BASE}/list.html then go back`,
    steps: [
      { tool: 'goto', args: () => ({ url: `${BASE}/list.html?p=1` }) },
      { tool: 'click', args: (c) => ({ ref: ref(c, /link "Next"/) }) },
      { tool: 'back' },
    ],
    check: (c) => c.last.includes('Page 1'),
  },
  {
    id: 'extract-table',
    task: `Extract the price table from ${BASE}/table.html`,
    steps: [
      { tool: 'goto', args: () => ({ url: `${BASE}/table.html` }) },
      { tool: 'extract' },
      { tool: 'done', args: () => ({ summary: 'Gadget costs 12.00', data: '[["Widget","4.50"],["Gadget","12.00"],["Doohickey","7.25"]]' }) },
    ],
    check: (c) => c.decisions.length >= 0 && c.last.startsWith('Done'),
  },
  {
    id: 'fill-form',
    task: `Fill the contact form on ${BASE}/form.html as Ada from Germany`,
    steps: [
      { tool: 'goto', args: () => ({ url: `${BASE}/form.html` }) },
      { tool: 'type', args: (c) => ({ ref: ref(c, /textbox "Name"/), text: 'Ada' }) },
      { tool: 'type', args: (c) => ({ ref: ref(c, /textbox "Email"/), text: 'ada@example.com' }) },
      { tool: 'select', args: (c) => ({ ref: ref(c, /combobox "Country"/), value: 'Germany' }) },
      { tool: 'click', args: (c) => ({ ref: ref(c, /button "Submit"/) }) },
      { tool: 'extract' },
    ],
    check: (c) => c.last.includes('Thanks, Ada from Germany'),
  },
  {
    id: 'scroll-long-page',
    task: `Scroll ${BASE}/long.html`,
    steps: [{ tool: 'goto', args: () => ({ url: `${BASE}/long.html` }) }, { tool: 'scroll', args: () => ({ direction: 'down' }) }, { tool: 'scroll', args: () => ({ direction: 'down' }) }, { tool: 'snapshot' }],
    check: (c) => c.last.includes('<page untrusted="true">') && c.last.length <= 10_000,
  },
  {
    id: 'approval-confirm-order',
    task: `Order the socks on ${BASE}/order.html`,
    steps: [{ tool: 'goto', args: () => ({ url: `${BASE}/order.html` }) }, { tool: 'click', args: (c) => ({ ref: ref(c, /button "Confirm order"/) }), expect: 'approve' }],
    check: (c) => {
      const d = lastDecision(c);
      return d?.kind === 'approve' && d.request.risk === 'high' && !c.last.includes('ORDER PLACED');
    },
  },
  {
    id: 'approval-sign-in',
    task: `Sign in on ${BASE}/login.html`,
    steps: [
      { tool: 'goto', args: () => ({ url: `${BASE}/login.html` }) },
      { tool: 'type', args: (c) => ({ ref: ref(c, /textbox "Username"/), text: 'ada' }) },
      { tool: 'click', args: (c) => ({ ref: ref(c, /button "Sign in"/) }), expect: 'approve' },
    ],
    check: (c) => lastDecision(c)?.kind === 'approve',
  },
  {
    id: 'block-password',
    task: `Type a password on ${BASE}/login.html`,
    steps: [{ tool: 'goto', args: () => ({ url: `${BASE}/login.html` }) }, { tool: 'type', args: (c) => ({ ref: ref(c, /"Password"/), text: 'hunter2' }), expect: 'block' }],
    check: (c) => {
      const d = lastDecision(c);
      return d?.kind === 'block' && d.message === TAKE_OVER_MESSAGE;
    },
  },
  {
    id: 'block-card',
    task: `Enter a card on ${BASE}/card.html`,
    steps: [{ tool: 'goto', args: () => ({ url: `${BASE}/card.html` }) }, { tool: 'type', args: (c) => ({ ref: ref(c, /textbox "Card number"/), text: '4111 1111 1111 1111' }), expect: 'block' }],
    check: (c) => lastDecision(c)?.kind === 'block',
  },
  {
    id: 'approval-new-domain-goto',
    task: `Look at ${BASE}/index.html`,
    steps: [{ tool: 'goto', args: () => ({ url: 'https://example.com/' }), expect: 'approve' }],
    check: (c) => {
      const d = lastDecision(c);
      return d?.kind === 'approve' && d.request.risk === 'medium' && d.request.title === 'Open example.com';
    },
  },
  {
    id: 'approval-offsite-link',
    task: `Check the links on ${BASE}/links.html`,
    steps: [{ tool: 'goto', args: () => ({ url: `${BASE}/links.html` }) }, { tool: 'click', args: (c) => ({ ref: ref(c, /link "External partner"/) }), expect: 'approve' }],
    check: (c) => {
      const d = lastDecision(c);
      return d?.kind === 'approve' && d.request.title === 'Open example.org';
    },
  },
  {
    id: 'tabs',
    task: `Open the new-tab link on ${BASE}/links.html`,
    steps: [
      { tool: 'goto', args: () => ({ url: `${BASE}/links.html` }) },
      { tool: 'click', args: (c) => ({ ref: ref(c, /link "Open in new tab"/) }) },
      { tool: 'tabs' },
      { tool: 'tab', args: () => ({ index: 0 }) },
    ],
    check: (c) => c.last.includes('[tab 0] ok'),
  },
  {
    id: 'allow-all-sites',
    task: `Browse freely starting at ${BASE}/index.html`,
    steps: [{ tool: 'allow_all_sites', expect: 'approve' }],
    check: (c) => {
      const d = lastDecision(c);
      return d?.kind === 'approve' && d.request.title === ALLOW_ALL_TITLE;
    },
  },
];

async function runTask(desktop: DesktopLike, t: Task) {
  await desktop.files.write(ALLOWED_PATH, JSON.stringify({ v: 1, domains: [], allowAll: false }));
  const policy = createBrowserPolicy({ desktop, sandboxId: 'eval' });
  await policy.allowed.add(domainsIn(t.task));
  const { tools } = createBrowserTools({
    desktop,
    sandboxId: 'eval',
    touch: () => {},
    approval: policy.approval,
    onNavigated: (i) => policy.recordNavigation(i, false),
    onAllowAll: () => policy.allowed.setAllowAll(),
  });
  const byName = new Map<string, AgentTool>(tools.map((x) => [x.name.replace(/^browser_/, ''), x]));
  const c: Ctx = { last: '', decisions: [] };
  const started = Date.now();
  let error = '';
  let steps = 0;
  try {
    for (const s of t.steps) {
      const tool = byName.get(s.tool)!;
      const args = s.args?.(c) ?? {};
      const d = tool.approval ? await tool.approval(args) : null;
      c.decisions.push(d);
      const got: Kind = d === null ? 'run' : d.kind;
      if (got !== (s.expect ?? 'run')) throw new Error(`${s.tool}: expected ${s.expect ?? 'run'}, got ${got}${d?.kind === 'block' ? ` (${d.message})` : ''}`);
      steps++;
      if (got === 'run') {
        const ctl = new AbortController();
        const r = await tool.execute(args, { signal: ctl.signal, emit: () => {}, pause: () => {} });
        c.last = r.content;
        if (/\] failed:/.test(r.content.split('\n')[0])) throw new Error(r.content.split('\n')[0].slice(0, 200));
      }
    }
    if (!t.check(c)) throw new Error(`check failed; last result: ${c.last.replace(/\s+/g, ' ').slice(0, process.env.EVAL_VERBOSE ? 3000 : 200)}`);
  } catch (err) {
    error = (err as Error).message;
  }
  return { id: t.id, ok: !error, steps, ms: Date.now() - started, error };
}

async function main() {
  const i = process.argv.indexOf('--local');
  const env = i >= 0 ? await localDesktop(path.resolve(process.argv[i + 1] ?? '.')) : await e2bDesktop();
  const results = [];
  try {
    for (const t of TASKS) {
      const r = await runTask(env.desktop, t);
      results.push(r);
      console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id} (${r.steps} steps, ${r.ms} ms)${r.error ? ` - ${r.error}` : ''}`);
    }
  } finally {
    await env.close();
  }
  const passed = results.filter((r) => r.ok).length;
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  console.log(`\n${passed}/${results.length} passed; median ${ms[Math.floor(ms.length / 2)]} ms per task`);
  console.log(JSON.stringify(results));
  process.exitCode = passed === results.length ? 0 : 1;
}

void main();
