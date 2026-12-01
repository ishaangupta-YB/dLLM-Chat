// Approval policy for the Vite sandbox tools (plan.md 6.4), pure so it can be
// unit tested. run_command: an allow-list of read-only / build commands runs
// without asking; anything else needs the user's approval (medium risk).
// install_packages: auto-approved only when every package is popular on npm.
import { validateSandboxPath } from './paths';

export type CommandDecision = { kind: 'allow' } | { kind: 'approve'; reason: string };

const SCRIPT_NAME = /^[A-Za-z0-9][\w:.-]{0,63}$/;
const SAFE_FLAG = /^--?[A-Za-z][\w-]*(=[\w.,:/@-]*)?$/;

/** Flag-or-path argument confined to the project. */
function isProjectArg(a: string): boolean {
  if (a.startsWith('-')) return SAFE_FLAG.test(a);
  if (a === '.') return true;
  // Directories have no extension: check the structural rules only.
  if (!/\.[A-Za-z0-9]+$/.test(a)) return /^(?!\.)[\w-]+(\/[\w-]+)*\/?$/.test(a) && !a.split('/').includes('node_modules');
  return validateSandboxPath(a).ok;
}

/** Decide whether a tokenized command may run without asking. */
export function commandDecision(argv: readonly string[]): CommandDecision {
  const [cmd, ...rest] = argv;
  const approve = (reason: string): CommandDecision => ({ kind: 'approve', reason });
  switch (cmd) {
    case 'npm': {
      const [sub, ...args] = rest;
      if ((sub === 'run' || sub === 'run-script') && args[0] && SCRIPT_NAME.test(args[0])) {
        // Extra args go to the script after "--" only.
        const extra = args.slice(1);
        if (!extra.length || (extra[0] === '--' && extra.slice(1).every((a) => SAFE_FLAG.test(a) || isProjectArg(a)))) {
          return { kind: 'allow' };
        }
        return approve('npm run with unusual arguments');
      }
      if ((sub === 'ls' || sub === 'list') && args.every((a) => SAFE_FLAG.test(a) || /^(@[\w.-]+\/)?[\w.-]+$/.test(a))) {
        return { kind: 'allow' };
      }
      if (sub === 'test' && !args.length) return { kind: 'allow' };
      return approve(`npm ${sub ?? ''} is not on the allow-list`);
    }
    case 'npx': {
      const [bin, ...args] = rest;
      if ((bin === 'vite' || bin === 'tsc') && args.every(isProjectArg)) return { kind: 'allow' };
      return approve('only "npx vite" and "npx tsc" run without approval');
    }
    case 'ls':
    case 'cat':
    case 'wc':
    case 'head':
    case 'tail':
      if (rest.every(isProjectArg)) return { kind: 'allow' };
      return approve('reads outside the project');
    case 'pwd':
      return rest.length ? approve('unexpected arguments') : { kind: 'allow' };
    default:
      return approve(`"${cmd}" is not on the allow-list`);
  }
}

/* ------------------------------------------------------------- packages */

export interface PackageSpec {
  name: string;
  version?: string;
  /** name or name@version, safe to pass as one argv entry. */
  spec: string;
}

const NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const VERSION = /^(?:latest|next|[~^]?\d+(?:\.(?:\d+|x|\*)){0,2}(?:-[0-9A-Za-z.-]+)?)$/;

export type PackageCheck = { ok: true; pkg: PackageSpec } | { ok: false; error: string };

/** npm package name (scoped ok) with optional @version (semver-ish, dist-tag latest/next). */
export function parsePackageSpec(raw: unknown): PackageCheck {
  if (typeof raw !== 'string') return { ok: false, error: 'Package must be a string.' };
  const s = raw.trim();
  if (!s || s.length > 214 + 40) return { ok: false, error: 'Package name is empty or too long.' };
  const at = s.lastIndexOf('@');
  const hasVersion = at > 0;
  const name = hasVersion ? s.slice(0, at) : s;
  const version = hasVersion ? s.slice(at + 1) : undefined;
  if (name.length > 214 || !NAME.test(name)) {
    return { ok: false, error: `"${s.slice(0, 80)}" is not a valid npm package name. Git URLs, paths and tarballs are not allowed.` };
  }
  if (version !== undefined && !VERSION.test(version)) {
    return { ok: false, error: `Version "${version.slice(0, 40)}" is not allowed. Use an exact version, ^x.y.z, ~x.y.z, latest or next.` };
  }
  return { ok: true, pkg: { name, version, spec: version ? `${name}@${version}` : name } };
}

/** Weekly downloads above which a package installs without asking. */
export const POPULAR_WEEKLY_DOWNLOADS = 1000;
export const MAX_PACKAGES_PER_CALL = 10;

/** null downloads = lookup failed (unknown package, timeout, network). */
export function packagesNeedApproval(downloads: { name: string; downloads: number | null }[]): string[] {
  return downloads.filter((d) => d.downloads === null || d.downloads <= POPULAR_WEEKLY_DOWNLOADS).map((d) => d.name);
}
