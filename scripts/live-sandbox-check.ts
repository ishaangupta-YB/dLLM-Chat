// Live E2B check for the sandbox platform (workstream 1A). Costs a few cents.
// Run: E2B_LIVE=1 node --experimental-strip-types scripts/live-sandbox-check.ts
// Uses E2B_API_KEY (or SANDBOX_KEY). Every sandbox it creates carries
// metadata app=dllm-chat-dev, has a <= 10 min timeout and is killed at the end.
// Mirrors the create options of lib/sandbox/server.ts (that module is
// server-only and uses path aliases, so it cannot be imported here).
import { createCipheriv, randomBytes } from 'node:crypto';
import { Sandbox, Template } from 'e2b';
import { Sandbox as Desktop } from '@e2b/desktop';

if (process.env.E2B_LIVE !== '1') {
  console.log('Set E2B_LIVE=1 to run the live sandbox check.');
  process.exit(0);
}
const apiKey = (process.env.E2B_API_KEY || process.env.SANDBOX_KEY || '').trim();
if (!apiKey) {
  console.error('E2B_API_KEY or SANDBOX_KEY is required.');
  process.exit(1);
}

const MIN = 60_000;
const RUN = randomBytes(4).toString('hex');
const metadata = { app: 'dllm-chat-dev', run: RUN };
const results: Record<string, unknown> = {};
const created: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clean = (e: unknown) => String(e instanceof Error ? `${e.name}: ${e.message}` : e).replace(/e2b_[A-Za-z0-9]+/g, 'e2b_***').slice(0, 300);

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t = Date.now();
  try {
    return await fn();
  } finally {
    results[`${label}Ms`] = Date.now() - t;
  }
}

async function pickTemplate(preferred: string, fallback: string): Promise<string> {
  try {
    if (await Template.exists(preferred, { apiKey })) return preferred;
  } catch {
    /* fall through */
  }
  return fallback;
}

async function fetchStatus(url: string, tries = 1): Promise<number | string> {
  let last: number | string = 'no attempt';
  for (let i = 0; i < tries; i++) {
    try {
      last = (await fetch(url, { redirect: 'manual' })).status;
      if (last === 200) return last;
    } catch (e) {
      last = clean(e);
    }
    await sleep(1000);
  }
  return last;
}

// ---- code sandbox ----
async function checkCode(): Promise<void> {
  const template = await pickTemplate(process.env.E2B_TEMPLATE_VITE || 'dllm-vite-react', 'base');
  results.codeTemplate = template;
  const sbx = await timed('codeCreate', () =>
    Sandbox.create(template, {
      apiKey,
      timeoutMs: 10 * MIN,
      metadata: { ...metadata, kind: 'code' },
      idempotencyKey: `live-${RUN}-code`,
      lifecycle: { onTimeout: 'pause', autoResume: false, pausedRetentionMs: 60 * MIN },
      network: {
        allowPublicTraffic: true,
        allowOut: ['registry.npmjs.org', 'registry.yarnpkg.com', 'github.com', 'codeload.github.com', 'objects.githubusercontent.com'],
        denyOut: ['0.0.0.0/0'],
        exposeLocalhostPorts: false,
      },
    }),
  );
  created.push(sbx.sandboxId);
  const info = await Sandbox.getInfo(sbx.sandboxId, { apiKey });
  results.codeResources = `${info.cpuCount} vCPU / ${info.memoryMB} MiB`;
  results.codeLifecycle = info.lifecycle;
  if (template !== 'base') results.codePreviewStatus = await fetchStatus(`https://${sbx.getHost(5173)}`, 15);
  const egress = await sbx.commands
    .run('curl -s -o /dev/null -w "%{http_code}" --max-time 8 https://registry.npmjs.org/react; echo; curl -s -o /dev/null -w "%{http_code}" --max-time 8 https://example.com || true', { timeoutMs: 30_000 })
    .then((r) => r.stdout.trim().split('\n'))
    .catch((e) => [clean(e)]);
  results.codeEgress = { npm: egress[0], exampleCom: egress[1] ?? 'blocked' };
  // heartbeat = getInfo + setTimeout
  await timed('codeHeartbeat', async () => {
    await Sandbox.getInfo(sbx.sandboxId, { apiKey });
    await Sandbox.setTimeout(sbx.sandboxId, 10 * MIN, { apiKey });
  });
  await timed('codePause', () => Sandbox.pause(sbx.sandboxId, { apiKey }));
  results.codeStateAfterPause = (await Sandbox.getInfo(sbx.sandboxId, { apiKey })).state;
  const resumed = await timed('codeResume', () => Sandbox.connect(sbx.sandboxId, { apiKey, timeoutMs: 10 * MIN }));
  const after = await Sandbox.getInfo(sbx.sandboxId, { apiKey });
  results.codeStartedAtResetOnResume = after.startedAt.getTime() > info.startedAt.getTime();
  if (template !== 'base') results.codePreviewAfterResume = await fetchStatus(`https://${resumed.getHost(5173)}`, 10);
  await timed('codeKill', () => Sandbox.kill(sbx.sandboxId, { apiKey }));
}

// ---- desktop sandbox ----
function vncResponse(password: string, challenge: Buffer): Buffer {
  const key = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) {
    const c = i < password.length ? password.charCodeAt(i) : 0;
    let r = 0;
    for (let b = 0; b < 8; b++) if (c & (1 << b)) r |= 1 << (7 - b);
    key[i] = r;
  }
  // Single DES via 2-key EDE with K1 = K2 (OpenSSL 3 dropped des-ecb).
  const cipher = createCipheriv('des-ede-ecb', Buffer.concat([key, key]), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}

/** RFB 3.8 VNC-auth handshake over noVNC's websockify. Returns 'ok', 'failed' or an error. */
async function vncAuth(wsUrl: string, password: string): Promise<string> {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl, ['binary']);
    ws.binaryType = 'arraybuffer';
    let buf = Buffer.alloc(0);
    let step = 0;
    const done = (v: string) => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve(v);
    };
    const timer = setTimeout(() => done('timeout'), 20_000);
    ws.onerror = () => {
      clearTimeout(timer);
      done('ws error');
    };
    ws.onmessage = (ev) => {
      buf = Buffer.concat([buf, Buffer.from(ev.data as ArrayBuffer)]);
      if (step === 0 && buf.length >= 12) {
        buf = buf.subarray(12);
        ws.send(Buffer.from('RFB 003.008\n'));
        step = 1;
      }
      if (step === 1 && buf.length >= 1 && buf.length >= 1 + buf[0]) {
        const types = [...buf.subarray(1, 1 + buf[0])];
        buf = buf.subarray(1 + buf[0]);
        if (!types.includes(2)) return done(`no vnc auth (types ${types.join(',')})`);
        ws.send(Buffer.from([2]));
        step = 2;
      }
      if (step === 2 && buf.length >= 16) {
        ws.send(vncResponse(password, buf.subarray(0, 16)));
        buf = buf.subarray(16);
        step = 3;
      }
      if (step === 3 && buf.length >= 4) {
        clearTimeout(timer);
        done(buf.readUInt32BE(0) === 0 ? 'ok' : 'failed');
      }
    };
  });
}

async function checkDesktop(): Promise<void> {
  const template = await pickTemplate(process.env.E2B_TEMPLATE_DESKTOP || 'dllm-desktop', 'desktop');
  results.desktopTemplate = template;
  const d = await timed('desktopCreate', () =>
    Desktop.create(template, {
      apiKey,
      timeoutMs: 5 * MIN,
      metadata: { ...metadata, kind: 'desktop' },
      idempotencyKey: `live-${RUN}-desktop`,
      resolution: [1280, 800],
      lifecycle: { onTimeout: 'kill', autoResume: false },
      network: { allowPublicTraffic: true, exposeLocalhostPorts: false },
    }),
  );
  created.push(d.sandboxId);
  const info = await d.getInfo();
  results.desktopResources = `${info.cpuCount} vCPU / ${info.memoryMB} MiB`;

  // Same stream start as lib/sandbox/client.ts ensureStream.
  const full = randomBytes(6).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 8);
  const view = randomBytes(6).toString('base64url').replace(/[^A-Za-z0-9]/g, 'y').slice(0, 8);
  const passfile = '/home/user/.vnc/dllm-pass';
  await timed('desktopStreamStart', async () => {
    await d.commands.run('pkill x11vnc || true');
    await d.files.write(passfile, `${full}\n__BEGIN_VIEWONLY__\n${view}\n`);
    await d.commands.run(`chmod 600 ${passfile}`);
    await d.commands.run(`x11vnc -bg -display :0 -forever -wait 50 -shared -rfbport 5900 -localhost -passwdfile ${passfile} 2>/tmp/x11vnc_stderr.log`);
    const h = await d.commands.run('cd /opt/noVNC/utils && ./novnc_proxy --vnc localhost:5900 --listen 6080 --web /opt/noVNC > /tmp/novnc.log 2>&1', { background: true, timeoutMs: 0 });
    await h.disconnect();
    for (let i = 0; i < 30; i++) {
      if ((await d.commands.run('netstat -tuln | grep ":6080 " || true')).stdout.trim()) break;
      await sleep(300);
    }
  });
  const host = d.getHost(6080);
  results.desktopStreamPageStatus = await fetchStatus(`https://${host}/vnc.html?autoconnect=true&view_only=true&password=${view}`, 10);
  const ws = `wss://${host}/websockify`;
  results.vncAuthFull = await vncAuth(ws, full);
  results.vncAuthView = await vncAuth(ws, view);
  results.vncAuthWrong = await vncAuth(ws, 'wrongpw1');
  results.vncPort5900Public = await fetchStatus(`https://${d.getHost(5900)}/`);
  const log = await d.commands.run('cat /tmp/x11vnc_stderr.log 2>/dev/null | grep -i -E "only|authenticat|passwd" | grep -v -i "viewer side" | tail -8 || true');
  results.x11vncLog = log.stdout.trim().split('\n').filter(Boolean);
  // A fresh connect (another serverless instance) keeps the stream running.
  const again = await timed('desktopConnect', () => Desktop.connect(d.sandboxId, { apiKey, timeoutMs: 5 * MIN }));
  results.streamSurvivesConnect = (await again.commands.run(`pgrep -f "passwdfile ${passfile}" || true`)).stdout.trim() !== '';
  try {
    again.stream.getAuthKey();
    results.sdkAuthKeyAfterConnect = 'available';
  } catch {
    results.sdkAuthKeyAfterConnect = 'lost (SDK keeps it in memory only)';
  }
  await timed('desktopKill', () => Desktop.kill(d.sandboxId, { apiKey }));
}

async function main(): Promise<void> {
  try {
    await checkCode().catch((e) => {
      results.codeError = clean(e);
    });
    await checkDesktop().catch((e) => {
      results.desktopError = clean(e);
    });
  } finally {
    for (const id of created) await Sandbox.kill(id, { apiKey }).catch(() => false);
    const left = await Sandbox.list({ apiKey, query: { metadata: { app: 'dllm-chat-dev', run: RUN } } }).nextItems();
    for (const s of left) await Sandbox.kill(s.sandboxId, { apiKey }).catch(() => false);
    results.leftRunning = left.length;
    console.log(JSON.stringify(results, null, 2));
  }
}

await main();
