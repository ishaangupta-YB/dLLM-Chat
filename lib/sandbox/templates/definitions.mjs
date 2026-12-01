// E2B template definitions (build-time only; used by scripts/build-templates.ts).
// File context is lib/sandbox so templates can copy both template files and the driver.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Template, waitForPort, waitForURL } from 'e2b';
import { DESKTOP_TEMPLATE, DLLM_DIR, NEXT_TEMPLATE, VITE_TEMPLATE } from './meta.mjs';

const CONTEXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE_VERSION = '22.23.5';

const ensureUser = [
  'id -u user >/dev/null 2>&1 || useradd -m -s /bin/bash user',
  `mkdir -p /home/user/app ${DLLM_DIR}`,
  'chown -R user:user /home/user',
];

// Rename *.tmpl (kept out of the repo's own tsc/eslint) back to their real names.
const untemplate = [
  'if [ -f gitignore.tmpl ]; then mv gitignore.tmpl .gitignore; fi',
  "find . -name '*.tmpl' -not -path './node_modules/*' -exec sh -c 'mv \"$1\" \"${1%.tmpl}\"' _ {} \\;",
];

/** dllm-vite-react: Vite + React + TS + Tailwind v4 + shadcn-style ui, dev server snapshotted warm. */
export function viteReactTemplate() {
  return Template({ fileContextPath: CONTEXT })
    .fromNodeImage('22')
    .setUser('root')
    .runCmd(ensureUser)
    .copy('templates/vite-react/app/', `${VITE_TEMPLATE.appDir}/`, { user: 'user' })
    .setUser('user')
    .setWorkdir(VITE_TEMPLATE.appDir)
    .runCmd([
      ...untemplate,
      'test -f package.json && test -f vite.config.ts && test -f src/App.tsx',
      'npm ci --no-audit --no-fund',
      'npm run check',
      'rm -rf dist',
    ])
    .setStartCmd(`mkdir -p ${DLLM_DIR} && ${VITE_TEMPLATE.devCommand}`, waitForPort(VITE_TEMPLATE.port));
}

/** dllm-desktop: E2B desktop (Ubuntu 22.04, XFCE, noVNC, google-chrome) + Node 22 + bdrv. */
export function desktopTemplate() {
  return Template({ fileContextPath: CONTEXT })
    .fromTemplate('desktop')
    .setUser('root')
    .runCmd([
      `curl -fsSL https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz -o /tmp/node.tar.xz`,
      'tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --exclude=CHANGELOG.md --exclude=README.md --exclude=LICENSE',
      'rm -f /tmp/node.tar.xz',
      'node -v',
      `mkdir -p ${DESKTOP_TEMPLATE.driverDir} /etc/opt/chrome/policies/managed`,
    ])
    .copy('templates/desktop/package.json', `${DESKTOP_TEMPLATE.driverDir}/package.json`)
    .copy(['browser/driver/bdrv.mjs', 'browser/driver/logic.mjs'], `${DESKTOP_TEMPLATE.driverDir}/`)
    .copy('templates/desktop/chrome-policy.json', '/etc/opt/chrome/policies/managed/dllm.json')
    .runCmd([
      `cd ${DESKTOP_TEMPLATE.driverDir} && npm install --omit=dev --no-audit --no-fund`,
      `chmod 755 ${DESKTOP_TEMPLATE.driverDir}/bdrv.mjs`,
      `ln -sf ${DESKTOP_TEMPLATE.driverDir}/bdrv.mjs ${DESKTOP_TEMPLATE.driver}`,
      'chmod 644 /etc/opt/chrome/policies/managed/dllm.json',
      'test -x /usr/bin/google-chrome',
      `${DESKTOP_TEMPLATE.driver} | grep -q '"ok":false'`,
      `mkdir -p ${DLLM_DIR} && chown -R user:user /home/user`,
    ])
    .setUser('user');
}

/** dllm-nextjs: create-next-app (pinned) with next dev --turbopack, first page compiled in the snapshot. */
export function nextjsTemplate() {
  return Template({ fileContextPath: CONTEXT })
    .fromNodeImage('22')
    .setUser('root')
    .runCmd(ensureUser)
    .setUser('user')
    .setWorkdir(NEXT_TEMPLATE.appDir)
    .runCmd(
      'npx -y create-next-app@16.4.6 . --ts --tailwind --eslint --app --src-dir --import-alias "@/*" --use-npm --turbopack --yes --disable-git',
    )
    .copy('templates/nextjs/next.config.ts.tmpl', `${NEXT_TEMPLATE.appDir}/next.config.ts`, { user: 'user' })
    .runCmd(['test -f next.config.ts && grep -q allowedDevOrigins next.config.ts', 'rm -rf .next'])
    .setStartCmd(`mkdir -p ${DLLM_DIR} && ${NEXT_TEMPLATE.devCommand}`, waitForURL(`http://localhost:${NEXT_TEMPLATE.port}`));
}

export const TEMPLATES = {
  vite: { meta: VITE_TEMPLATE, build: viteReactTemplate },
  desktop: { meta: DESKTOP_TEMPLATE, build: desktopTemplate },
  nextjs: { meta: NEXT_TEMPLATE, build: nextjsTemplate },
};
