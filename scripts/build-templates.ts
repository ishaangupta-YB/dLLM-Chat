// Build the E2B templates. Usage:
//   npm run templates:build              # all three
//   npm run templates:build -- vite      # one of: vite, desktop, nextjs
//   npm run templates:build -- --rollback vite v3-20261201T1900   # point `default` at an older build
// Key: E2B_API_KEY, falling back to SANDBOX_KEY. Never printed.
//
// Versioning: each build gets tags `default` (what Sandbox.create('<name>') uses) and
// `v<TEMPLATE_VERSION>-<UTC timestamp>`. Roll back by re-pointing `default` at an older tag.
import { Template, defaultBuildLogger } from 'e2b';
import { TEMPLATES } from '../lib/sandbox/templates/definitions.mjs';
import { TEMPLATE_VERSION } from '../lib/sandbox/templates/meta.mjs';

type Key = keyof typeof TEMPLATES;

const apiKey = process.env.E2B_API_KEY || process.env.SANDBOX_KEY;
if (!apiKey) {
  console.error('Set E2B_API_KEY (or SANDBOX_KEY).');
  process.exit(1);
}

const args = process.argv.slice(2);

if (args[0] === '--rollback') {
  const key = args[1] as Key;
  const tag = args[2];
  if (!TEMPLATES[key] || !tag) {
    console.error('Usage: --rollback <vite|desktop|nextjs> <tag>');
    process.exit(1);
  }
  const name = TEMPLATES[key].meta.name;
  const info = await Template.assignTags(`${name}:${tag}`, 'default', { apiKey });
  console.log(`${name}: default -> ${tag} (build ${info.buildId})`);
  process.exit(0);
}

const keys = (args.length ? args : Object.keys(TEMPLATES)) as Key[];
for (const k of keys) {
  if (!TEMPLATES[k]) {
    console.error(`Unknown template "${k}". Use: ${Object.keys(TEMPLATES).join(', ')}`);
    process.exit(1);
  }
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13).toLowerCase();
const versionTag = `v${TEMPLATE_VERSION}-${stamp}`;
const verbose = process.env.BUILD_LOGS === '1';
let failed = false;

for (const k of keys) {
  const { meta, build } = TEMPLATES[k];
  const t0 = Date.now();
  console.log(`\n== ${meta.name} (${meta.cpuCount} vCPU, ${meta.memoryMB} MB) tags: default, ${versionTag}`);
  try {
    const info = await Template.build(build(), meta.name, {
      apiKey,
      tags: ['default', versionTag],
      cpuCount: meta.cpuCount,
      memoryMB: meta.memoryMB,
      onBuildLogs: verbose ? defaultBuildLogger() : undefined,
    });
    const secs = Math.round((Date.now() - t0) / 1000);
    console.log(`OK ${info.name} templateId=${info.templateId} buildId=${info.buildId} tags=${info.tags.join(',')} ${secs}s`);
  } catch (e) {
    failed = true;
    console.error(`FAILED ${meta.name} after ${Math.round((Date.now() - t0) / 1000)}s: ${e instanceof Error ? e.message : e}`);
  }
}
process.exit(failed ? 1 : 0);
