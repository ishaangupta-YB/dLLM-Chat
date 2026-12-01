// Path rules for the Vite sandbox engine (pure, safe on client and server).
// Wraps lib/code-agent/files.ts validatePath (relative, no "." / "..", no
// hidden segments, no backslashes) and adds the extensions a React + Vite +
// TypeScript project needs plus a deny-list for dependency, build and VCS
// directories, secrets and the lockfile.
import { byteLength, validateContent, validatePath, type PathCheck } from '@/lib/code-agent/files';

/** Project root inside the sandbox (template dllm-vite-react). */
export const APP_DIR = '/home/user/app';
/** Vite dev server log written by the template's start command. */
export const VITE_LOG = '/home/user/.dllm/vite.log';

export const VITE_LIMITS = {
  /** Files the browser mirror / request body may hold (HTML engine: 30). */
  maxFiles: 200,
  /** Total bytes written back on restore / sync. */
  maxTotalBytes: 3 * 1024 * 1024,
  /** Template snapshot after create. */
  snapshotMaxFiles: 150,
  snapshotMaxBytes: 400 * 1024,
  /** list_files output entries. */
  listMaxEntries: 400,
} as const;

export const VITE_EXTENSIONS = [
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'css',
  'html',
  'json',
  'md',
  'svg',
  'txt',
] as const;

/** Directories never read, listed or written by the agent. */
export const EXCLUDED_DIRS = ['node_modules', 'dist', 'build', '.git', '.vite', 'coverage'] as const;

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml'];

/**
 * Validate a project-relative path for the sandbox engine.
 * `write` additionally forbids lockfiles (npm owns them).
 */
export function validateSandboxPath(raw: unknown, opts: { write?: boolean } = {}): PathCheck {
  if (typeof raw !== 'string') return { ok: false, error: 'Path must be a string.' };
  const trimmed = raw.trim();
  const ext = trimmed.includes('.') ? trimmed.slice(trimmed.lastIndexOf('.') + 1).toLowerCase() : '';
  if (!(VITE_EXTENSIONS as readonly string[]).includes(ext)) {
    // Explicit message for secrets before the generic one.
    if (/(^|\/)\.env/i.test(trimmed)) return { ok: false, error: 'Environment files (.env*) are off limits.' };
    return { ok: false, error: `Unsupported file type. Allowed: ${VITE_EXTENSIONS.map((e) => '.' + e).join(', ')}.` };
  }
  // The shared validator only knows the HTML engine's extensions: check the
  // structural rules on a stand-in name with an allowed extension.
  const base = validatePath(trimmed.slice(0, trimmed.length - ext.length) + 'js');
  if (!base.ok) return base;
  const path = base.path.slice(0, base.path.length - 2) + trimmed.slice(trimmed.length - ext.length);
  const segments = path.split('/');
  if (segments.some((s) => s.toLowerCase().startsWith('.env'))) return { ok: false, error: 'Environment files (.env*) are off limits.' };
  if (segments.some((s) => (EXCLUDED_DIRS as readonly string[]).includes(s))) {
    return { ok: false, error: `Paths inside ${EXCLUDED_DIRS.join(', ')} are off limits.` };
  }
  if (opts.write && LOCKFILES.includes(path)) return { ok: false, error: 'The lockfile is managed by npm. Use install_packages.' };
  return { ok: true, path };
}

/** Files mirrored into the browser right after a sandbox is created. */
export function isSnapshotPath(path: string): boolean {
  if (path === 'index.html' || path === 'package.json' || path === 'vite.config.ts') return true;
  if (/^tsconfig[\w.-]*\.json$/.test(path)) return true;
  return path.startsWith('src/') && validateSandboxPath(path).ok;
}

export type FilesCheck = { ok: true } | { ok: false; error: string };

/** Body/mirror files for the sandbox engine. */
export function validateSandboxFiles(files: Record<string, string>): FilesCheck {
  const keys = Object.keys(files);
  if (keys.length > VITE_LIMITS.maxFiles) return { ok: false, error: `At most ${VITE_LIMITS.maxFiles} files.` };
  let total = 0;
  for (const k of keys) {
    const p = validateSandboxPath(k);
    if (!p.ok || p.path !== k) return { ok: false, error: `Invalid file path "${k.slice(0, 80)}": ${p.ok ? 'not normalised' : p.error}` };
    const c = validateContent(files[k]);
    if (!c.ok) return { ok: false, error: `${k}: ${c.error}` };
    total += byteLength(files[k]);
  }
  if (total > VITE_LIMITS.maxTotalBytes) return { ok: false, error: `Project is larger than ${VITE_LIMITS.maxTotalBytes / 1024 / 1024} MB.` };
  return { ok: true };
}

/** Absolute sandbox path for a validated relative path. */
export const absPath = (rel: string) => `${APP_DIR}/${rel}`;
