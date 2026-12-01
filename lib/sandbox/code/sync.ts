import 'server-only';
// Browser mirror <-> sandbox. The browser holds the only durable copy of a
// Vite project (no DB). Before each agent run the mirror is written into the
// sandbox where it differs (hand edits, version restores, or a fresh sandbox
// after the old one expired: "Restore"). After a create, the template's
// source files are read back so the mirror starts complete.
import { createHash } from 'node:crypto';
import type { Sandbox } from 'e2b';
import type { ChatStreamEvent } from '@/lib/chat/protocol';
import { byteLength, validateContent } from '@/lib/code-agent/files';
import { absPath, isSnapshotPath, validateSandboxPath, VITE_LIMITS } from './paths';
import { runArgv, walkProject } from './tools';

const sha1 = (s: string) => createHash('sha1').update(s, 'utf8').digest('hex');

/** sha1 of each existing path in the sandbox (one command for all files). */
export async function sandboxHashes(sandbox: Sandbox, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < paths.length; i += 100) {
    const batch = paths.slice(i, i + 100);
    // Missing files make sha1sum exit 1; existing ones are still printed.
    const o = await runArgv(sandbox, ['sha1sum', '--', ...batch], { timeoutMs: 20_000 });
    for (const line of o.stdout.split('\n')) {
      const m = /^([0-9a-f]{40}) [ *](.+)$/.exec(line.trim());
      if (m) out.set(m[2], m[1]);
    }
  }
  return out;
}

export interface SyncResult {
  written: string[];
  skipped: string[];
}

/**
 * Write mirror files that are missing or different in the sandbox. Skips
 * invalid paths (node_modules, lockfiles, .env, unsupported types) and stops
 * at VITE_LIMITS.maxTotalBytes.
 */
export async function syncMirrorToSandbox(sandbox: Sandbox, files: Record<string, string>): Promise<SyncResult> {
  const skipped: string[] = [];
  const candidates: string[] = [];
  for (const [k, v] of Object.entries(files)) {
    const p = validateSandboxPath(k, { write: true });
    if (!p.ok || p.path !== k || !validateContent(v).ok) skipped.push(k);
    else candidates.push(k);
  }
  if (!candidates.length) return { written: [], skipped };
  const hashes = await sandboxHashes(sandbox, candidates);
  const entries: { path: string; data: string }[] = [];
  const written: string[] = [];
  let total = 0;
  for (const p of candidates) {
    const content = files[p];
    if (hashes.get(p) === sha1(content)) continue;
    total += byteLength(content);
    if (total > VITE_LIMITS.maxTotalBytes) {
      skipped.push(p);
      continue;
    }
    entries.push({ path: absPath(p), data: content });
    written.push(p);
  }
  if (entries.length) await sandbox.files.write(entries);
  return { written, skipped };
}

/**
 * Read the template's source files (src/**, index.html, package.json,
 * vite.config.ts, tsconfig*.json) and emit them as `file` events for paths
 * the mirror does not have (the mirror wins; it was just written back).
 */
export async function emitSourceSnapshot(
  sandbox: Sandbox,
  mirror: Record<string, string>,
  emit: (e: ChatStreamEvent) => void,
): Promise<string[]> {
  const { files } = await walkProject(sandbox, '', VITE_LIMITS.listMaxEntries);
  const picked = files.filter((f) => isSnapshotPath(f.path) && !Object.hasOwn(mirror, f.path)).slice(0, VITE_LIMITS.snapshotMaxFiles);
  const emitted: string[] = [];
  let total = 0;
  for (const f of picked) {
    if (total + f.size > VITE_LIMITS.snapshotMaxBytes) continue;
    let content: string;
    try {
      content = await sandbox.files.read(absPath(f.path), { format: 'text' });
    } catch {
      continue;
    }
    if (!validateContent(content).ok) continue;
    total += byteLength(content);
    if (total > VITE_LIMITS.snapshotMaxBytes) break;
    emit({ t: 'file', path: f.path, content });
    emitted.push(f.path);
  }
  return emitted;
}
