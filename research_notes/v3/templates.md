# v3 E2B templates: build and live verification (workstream 1B)

Measured on 2026-12-01/02 with `e2b` 2.67.1 and `@e2b/desktop` 2.5.0, using the owner's key. Every test sandbox carried
`metadata.app = 'dllm-chat-dev'` and was killed in `finally`.

## Definitions
- Source: `lib/sandbox/templates/definitions.mjs`. Constants such as paths, ports and names: `lib/sandbox/templates/meta.mjs` (typed re-export `lib/sandbox/templates/index.ts`).
- Build: `npm run templates:build [-- vite|desktop|nextjs]`. Set `BUILD_LOGS=1` for the full build log.
- The `.ts`/`.tsx` files of the Vite app are stored as `*.tmpl` (and `gitignore.tmpl`) so the repo's own tsc and eslint ignore them. The build renames them back.

## Versioning and rollback
- Each build gets two tags: `default`, which `Sandbox.create('<name>')` uses, and `v<TEMPLATE_VERSION>-<utc stamp>` (e.g. `v3-20261201t2354`). E2B lowercases tags.
- To roll back, point `default` at an older build: `npm run templates:build -- --rollback desktop v3-20261201t2355` (calls `Template.assignTags('<name>:<tag>', 'default')`).
- To pin a build in the app, set env `E2B_TEMPLATE_VITE=dllm-vite-react:v3-...`. The `name:buildId` form also works.

## Builds
| Template | Resources | templateId | buildId (default) | Version tag | Build time |
| --- | --- | --- | --- | --- | --- |
| dllm-vite-react | 2 vCPU / 2048 MB | zyhwhhubk4ig08jlphrk | c61f60a5-2f01-45e8-b47c-8c011a7b61a8 | v3-20261201t2354 | 58 s |
| dllm-desktop | 2 vCPU / 4096 MB | 3i2tthrgl3d8w0qpvl3s | 0eafae8d-2646-4d49-92f9-231d4f73b7fb | v3-20261202t0002 | 39 s (first build c7ff7ace…, v3-20261201t2355, 43 s) |
| dllm-nextjs | 2 vCPU / 4096 MB | vfqu4xg50j8opu1yavnx | fd6c1d97-2dbe-4788-aba7-66a8d6d58493 | v3-20261201t2355 | 100 s |

## dllm-vite-react
- Image: `node:22`. Vite 8.4, React 19.3, TypeScript 7.0 (native tsc), Tailwind 4.3 through `@tailwindcss/vite`, `tw-animate-css`, `lucide-react`, `clsx`, `tailwind-merge`, `cva`, `@radix-ui/react-slot`. All versions are pinned exactly, and a `package-lock.json` is committed and installed with `npm ci`.
- Alias `@/` points to `src` in both tsconfig and vite. shadcn-style `button`, `card` and `input` are written by hand (no interactive CLI). A `components.json` is included so the `npx shadcn add` CLI works later.
- App at `/home/user/app`, owned by `user`. The dev server log is at `/home/user/.dllm/vite.log`. The start command is `npm run dev`, snapshotted with `waitForPort(5173)`.
- `npm run check` = `tsc -b --noEmit && vite build --logLevel error`. It exits non-zero on type errors (verified with an injected TS2322) and takes about 2.8 s in the sandbox.

Live results:
| Check | Result |
| --- | --- |
| Cold create (`Sandbox.create`) | 1.3 s |
| `GET https://5173-<id>.e2b.app` | 200, app HTML, 3.0 s on the first request |
| Local Playwright Chromium render | 2.0 s |
| HMR after `files.write(App.tsx)` | **works through the E2B edge without `maskRequestHost`**: `wss://5173-<id>.e2b.app/?token=…`, `[vite] hot updated: /src/App.tsx`, page updated in 1.9 s, no reload (window marker kept) |
| `npm run check` | exit 0 in 2.8 s, fails on a type error |
| Owner / runtime | `user`, node v22.23.5 |
| Pause | 0.75 s |
| Connect after pause (resume) | 0.23 s. The dev server served 200 again within 0.4 s |
| `exposeLocalhostPorts:false` | works (envd 0.12.1): a server bound to 127.0.0.1:8000 gives **502** on its public URL, one bound to 0.0.0.0:8001 gives 200 |

## dllm-desktop
- Starts from `fromTemplate('desktop')`: Ubuntu 22.04, XFCE, x11vnc, noVNC at `/opt/noVNC`, `/usr/bin/google-chrome`. Adds Node v22.23.5 (nodejs.org tarball into `/usr/local`), `/opt/bdrv` (`playwright-core@1.65.1`, `bdrv.mjs`, `logic.mjs`) and `/usr/local/bin/bdrv -> /opt/bdrv/bdrv.mjs`.
- The template adds no start command and starts neither x11vnc nor Chrome. The `@e2b/desktop` SDK starts Xvfb and XFCE on create, and 1A starts x11vnc. The build checked `which x11vnc netstat pgrep`, and no x11vnc process runs after create.
- Chrome managed policy at `/etc/opt/chrome/policies/managed/dllm.json`: `DownloadRestrictions: 3` (all downloads blocked), `URLBlocklist` for `file://*`, `view-source:*`, `javascript:*` and chrome settings/extensions, plus no password manager or autofill, no sign-in or sync, and no extensions. This is a second layer beneath the driver's own URL policy and `Browser.setDownloadBehavior: deny`.

Live results (`@e2b/desktop` `Sandbox.create('dllm-desktop', {resolution:[1280,800], network:{allowPublicTraffic:true, exposeLocalhostPorts:false}})`):
| Check | Result |
| --- | --- |
| Cold create, including Xvfb and XFCE start by the SDK | 5.7 to 5.8 s |
| First `bdrv` call (lazy Chrome launch) | 9 to 17 s. **2B should send a warm-up `bdrv {cmd:'tabs'}` right after create.** |
| Later `bdrv` calls | 0.5 to 1.6 s each (snapshot 0.5 to 0.9 s, click 1.6 s, goto 1.3 to 3.3 s) |
| goto example.com → snapshot → click "Learn more" → iana.org → back → text → scroll → tabs | all ok |
| screenshot | `{data, mime:'image/jpeg'}`, 1273x690, 50 to 78 KB (limit 150 KB) |
| goto `file:///etc/passwd`, `http://127.0.0.1:9222/json`, `http://169.254.169.254/` | blocked (scheme / loopback / private) |
| Local form (python http.server on 127.0.0.1:8123, `BDRV_ALLOW_LOCAL=1`) | Password: `sensitive:true, formHasPassword:true`. "Sign in": `isSubmit:true, formHasPassword:true`. "Confirm order": `isSubmit:true, formHasPayment:true`. Card field: `sensitive:true` (cc-number). `type` into the password field is refused, the email field types fine. Without `BDRV_ALLOW_LOCAL` the same URL is blocked. |
| Live view: `stream.start({requireAuth:true})` + `getUrl({authKey, viewOnly:true})` in local Playwright | HTTP 200, noVNC canvas 1280x800 |

## dllm-nextjs
- `node:22` + `create-next-app@16.4.6` (app router, src dir, Tailwind, ESLint, `@/*`). `next.config.ts` adds `allowedDevOrigins: ['*.e2b.app']`, which Next 16 needs so dev assets and HMR are served cross-origin.
- Start: `npx next dev --turbopack -H 0.0.0.0 -p 3000 > /home/user/.dllm/next.log 2>&1`. The ready check is `waitForURL('http://localhost:3000')` rather than `waitForPort`, so the first compile of `/` runs before the snapshot.
- Live: create 3.9 s, `GET https://3000-<id>.e2b.app` 200 with Next markup in 9.6 s (the first request after resume still compiles), app owned by `user`, log written. HMR was not tested for Next.
