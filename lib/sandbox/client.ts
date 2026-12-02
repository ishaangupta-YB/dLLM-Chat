import 'server-only';
import { Sandbox, type SandboxOpts } from 'e2b';
import { Sandbox as DesktopSandbox } from '@e2b/desktop';
import { vncPasswords } from './ownership';
import { POLICY, type SandboxKind } from './policy';

// Thin wrapper over the E2B SDKs behind a small interface, so server.ts can run
// against the real service or the in-memory mock (lib/sandbox/mock.ts) and
// tests can inject a fake. Every call takes the API key explicitly: the SDK
// never reads E2B_API_KEY from the environment here.

export class SandboxError extends Error {
  constructor(
    message: string,
    /** HTTP status to return; 404 for any ownership failure (never 403). */
    public status: number,
    public code: 'not_found' | 'quota' | 'rate_limited' | 'budget' | 'disabled' | 'upstream' | 'bad_request',
  ) {
    super(message);
    this.name = 'SandboxError';
  }
}

/** The fields of E2B SandboxInfo the platform uses. */
export interface SandboxInfoLite {
  sandboxId: string;
  metadata: Record<string, string>;
  state: 'running' | 'paused';
  startedAt: Date;
  endAt: Date;
  cpuCount: number;
  memoryMB: number;
}

export interface CreateOptions {
  template: string;
  timeoutMs: number;
  metadata: Record<string, string>;
  idempotencyKey: string;
  lifecycle: NonNullable<SandboxOpts['lifecycle']>;
  network: NonNullable<SandboxOpts['network']>;
}

export interface SandboxBackend {
  readonly mock: boolean;
  /** All pages of Sandbox.list for the query. */
  list(apiKey: string, query: { metadata?: Record<string, string>; state?: Array<'running' | 'paused'> }): Promise<SandboxInfoLite[]>;
  /** null when the sandbox does not exist. */
  getInfo(apiKey: string, sandboxId: string): Promise<SandboxInfoLite | null>;
  createCode(apiKey: string, opts: CreateOptions): Promise<Sandbox>;
  createDesktop(apiKey: string, opts: CreateOptions & { resolution: [number, number] }): Promise<DesktopSandbox>;
  /** Resumes a paused sandbox. */
  connect(apiKey: string, sandboxId: string, timeoutMs: number): Promise<Sandbox>;
  connectDesktop(apiKey: string, sandboxId: string, timeoutMs: number): Promise<DesktopSandbox>;
  /** Idempotent: a missing or already paused sandbox is fine. */
  pause(apiKey: string, sandboxId: string): Promise<void>;
  /** Idempotent: a missing sandbox is fine. */
  kill(apiKey: string, sandboxId: string): Promise<void>;
  setTimeout(apiKey: string, sandboxId: string, timeoutMs: number): Promise<void>;
  previewUrl(sandbox: Sandbox, port: number): string;
  /** Make sure the auth-protected noVNC stream runs, then build its URL. */
  streamUrl(desktop: DesktopSandbox, interactive: boolean): Promise<string>;
}

export function isNotFound(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const name = (e as { name?: string }).name ?? '';
  const msg = String((e as { message?: string }).message ?? '');
  return name === 'SandboxNotFoundError' || name === 'NotFoundError' || /\b404\b/.test(msg) || /not found/i.test(msg);
}

export function isTemplateMissing(e: unknown): boolean {
  const msg = String((e as { message?: string })?.message ?? '');
  // Also "tag 'default' does not exist for template ..." while a template's
  // first build is still running (seen live).
  return /template\b.*\bnot found/i.test(msg) || /tag\b.*\bdoes not exist for template/i.test(msg);
}

/** Error text safe for logs: no API keys, bounded length. */
export function redact(e: unknown): string {
  const raw = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return raw.replace(/e2b_[A-Za-z0-9]+/g, 'e2b_***').replace(/password=[^&\s]+/gi, 'password=***').slice(0, 300);
}

function lite(i: {
  sandboxId: string;
  metadata?: Record<string, string>;
  state: 'running' | 'paused';
  startedAt: Date;
  endAt: Date;
  cpuCount: number;
  memoryMB: number;
}): SandboxInfoLite {
  return {
    sandboxId: i.sandboxId,
    metadata: i.metadata ?? {},
    state: i.state,
    startedAt: new Date(i.startedAt),
    endAt: new Date(i.endAt),
    cpuCount: i.cpuCount,
    memoryMB: i.memoryMB,
  };
}

const VNC_PORT = 5900;
const NOVNC_PORT = POLICY.desktop.publicPort;
const VNC_PASSFILE = '/home/user/.vnc/dllm-pass';

/**
 * Our own stream start instead of desktop.stream.start({requireAuth:true}):
 * the SDK keeps its random password only in process memory (lost after
 * Desktop.connect on another serverless instance; verified live) and its
 * view-only flag is a noVNC client hint only. Here the passwords are derived
 * from the root secret (ownership.vncPasswords) and x11vnc enforces a separate
 * view-only password. Commands only interpolate fixed alphanumeric values.
 */
async function ensureStream(desktop: DesktopSandbox): Promise<void> {
  const { full, view } = vncPasswords(desktop.sandboxId);
  const ours = await desktop.commands
    .run(`pgrep -f "passwdfile ${VNC_PASSFILE}"`)
    .then((r) => r.stdout.trim() !== '')
    .catch(() => false);
  if (!ours) {
    // Anything else on the VNC port (e.g. a template's -nopw server) must go.
    await desktop.commands.run('pkill x11vnc || true').catch(() => {});
    await desktop.files.write(VNC_PASSFILE, `${full}\n__BEGIN_VIEWONLY__\n${view}\n`);
    await desktop.commands.run(`chmod 600 ${VNC_PASSFILE}`);
    const display = /^:[0-9]{1,2}$/.test(desktop.display) ? desktop.display : ':0';
    await desktop.commands.run(
      `x11vnc -bg -display ${display} -forever -wait 50 -shared -rfbport ${VNC_PORT} -localhost -passwdfile ${VNC_PASSFILE} 2>/tmp/x11vnc_stderr.log`,
    );
  }
  const listening = async () =>
    desktop.commands
      .run(`netstat -tuln | grep ":${NOVNC_PORT} " || true`)
      .then((r) => r.stdout.trim() !== '')
      .catch(() => false);
  if (await listening()) return;
  const h = await desktop.commands.run(
    `cd /opt/noVNC/utils && ./novnc_proxy --vnc localhost:${VNC_PORT} --listen ${NOVNC_PORT} --web /opt/noVNC > /tmp/novnc.log 2>&1`,
    { background: true, timeoutMs: 0 },
  );
  await h.disconnect().catch(() => {});
  for (let i = 0; i < 30; i++) {
    if (await listening()) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new SandboxError('Could not start the desktop stream.', 502, 'upstream');
}

export function buildStreamUrl(host: string, sandboxId: string, interactive: boolean): string {
  const { full, view } = vncPasswords(sandboxId);
  const url = new URL(`https://${host}/vnc.html`);
  url.searchParams.set('autoconnect', 'true');
  url.searchParams.set('resize', 'scale');
  if (!interactive) url.searchParams.set('view_only', 'true');
  url.searchParams.set('password', interactive ? full : view);
  return url.toString();
}

export const realBackend: SandboxBackend = {
  mock: false,
  async list(apiKey, query) {
    const out: SandboxInfoLite[] = [];
    const pager = Sandbox.list({ apiKey, query, limit: 100 });
    for (let page = 0; page < 20 && pager.hasNext; page++) {
      for (const i of await pager.nextItems()) out.push(lite(i));
    }
    return out;
  },
  async getInfo(apiKey, sandboxId) {
    try {
      return lite(await Sandbox.getInfo(sandboxId, { apiKey }));
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  },
  async createCode(apiKey, o) {
    return Sandbox.create(o.template, {
      apiKey,
      timeoutMs: o.timeoutMs,
      metadata: o.metadata,
      idempotencyKey: o.idempotencyKey,
      lifecycle: o.lifecycle,
      network: o.network,
    });
  },
  async createDesktop(apiKey, o) {
    return DesktopSandbox.create(o.template, {
      apiKey,
      timeoutMs: o.timeoutMs,
      metadata: o.metadata,
      idempotencyKey: o.idempotencyKey,
      lifecycle: o.lifecycle,
      network: o.network,
      resolution: o.resolution,
    });
  },
  async connect(apiKey, sandboxId, timeoutMs) {
    return Sandbox.connect(sandboxId, { apiKey, timeoutMs });
  },
  async connectDesktop(apiKey, sandboxId, timeoutMs) {
    return DesktopSandbox.connect(sandboxId, { apiKey, timeoutMs });
  },
  async pause(apiKey, sandboxId) {
    try {
      await Sandbox.pause(sandboxId, { apiKey });
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  },
  async kill(apiKey, sandboxId) {
    try {
      await Sandbox.kill(sandboxId, { apiKey });
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  },
  async setTimeout(apiKey, sandboxId, timeoutMs) {
    await Sandbox.setTimeout(sandboxId, timeoutMs, { apiKey });
  },
  previewUrl(sandbox, port) {
    return `https://${sandbox.getHost(port)}`;
  },
  async streamUrl(desktop, interactive) {
    await ensureStream(desktop);
    return buildStreamUrl(desktop.getHost(NOVNC_PORT), desktop.sandboxId, interactive);
  },
};

export type { SandboxKind };
