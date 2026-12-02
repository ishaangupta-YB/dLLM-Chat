# Workstream 1B report: E2B templates and in-sandbox browser driver

Branch `v3-1b`, based on `claude/ecstatic-meitner-rsz19t` @ 6099e41. Not pushed or merged.

## Delivered
- `lib/sandbox/templates/`: `meta.mjs` (names, ports, paths), `index.ts` (typed re-export for app code), `definitions.mjs` (e2b `Template` builders), `vite-react/app/**` (starter app; `.ts`/`.tsx` stored as `*.tmpl`), `desktop/{package.json, chrome-policy.json}`, `nextjs/next.config.ts.tmpl`.
- `scripts/build-templates.ts`: builds all three, or one with `-- vite|desktop|nextjs`. Tags each build `default` + `v3-<stamp>`. `--rollback <key> <tag>` re-points `default`. Set `BUILD_LOGS=1` for the build log.
- `lib/sandbox/browser/driver/bdrv.mjs` (driver) and `logic.mjs` (pure logic). `tests/unit/browser-driver-logic.test.ts` has 29 tests.
- `research_notes/v3/templates.md` (builds, timings, verification) and `research_notes/v3/browser-snapshot.md` (snapshot method and measurements).

## Built (live)
| Template | Resources | templateId | default build | tag |
| --- | --- | --- | --- | --- |
| dllm-vite-react | 2 / 2048 | zyhwhhubk4ig08jlphrk | c61f60a5-2f01-45e8-b47c-8c011a7b61a8 | v3-20261201t2354 (58 s) |
| dllm-desktop | 2 / 4096 | 3i2tthrgl3d8w0qpvl3s | 0eafae8d-2646-4d49-92f9-231d4f73b7fb | v3-20261202t0002 (39 s) |
| dllm-nextjs | 2 / 4096 | vfqu4xg50j8opu1yavnx | fd6c1d97-2dbe-4788-aba7-66a8d6d58493 | v3-20261201t2355 (100 s) |

## Live-verified
- **Vite:** cold create 1.3 s. The public URL returns 200 with the app HTML. **HMR works over `wss://5173-<id>.e2b.app` with no `maskRequestHost`**: the page updated in 1.9 s after `files.write` without a reload. `npm run check` exits 0 in 2.8 s and fails on type errors. Pause 0.75 s; resume via connect 0.23 s, after which the dev server serves again. Owner is `user`, log at `/home/user/.dllm/vite.log`.
- **`exposeLocalhostPorts:false`:** works with our templates (envd 0.12.1). A listener bound to 127.0.0.1 returns 502 on its public URL; one bound to 0.0.0.0 returns 200.
- **Desktop + bdrv:** goto, snapshot, click (a link into iana.org), back, text, scroll, tabs, screenshot (`{data, mime}`, 50 to 78 KB) and inspect all work. `file:`, loopback (CDP 9222) and `169.254.169.254` are blocked. On the local form page, inspect flags password, payment and submit correctly. `type` into a password field is refused. `BDRV_ALLOW_LOCAL` gates loopback. The noVNC auth stream returns 200 with a 1280x800 canvas in local Playwright.
- **Snapshot spike:** HN about 1.9k tokens, Wikipedia "Web browser" about 5.2k, BBC News about 3.1k. All are untruncated, and refs resolve after scrolling.
- **Next.js:** boots. Create 3.9 s, the public URL returns 200 with Next markup on the first GET in 9.6 s.
- **Not verified:** Next.js HMR. Download denial was not exercised with a real download (it relies on CDP `deny` plus the Chrome policy).

## Driver contract notes (for 2B and 1A)
- Invocation and commands follow CONTRACTS.md exactly. Every result also carries `url` and `title`.
- `screenshot` → `{ok, url, title, data, mime:'image/jpeg', width, height, bytes}` (fields changed to `{data, mime}` at 1A's request).
- `inspect` additionally returns `hrefDomain` for links. `domain` is the current page's domain.
- `scroll` → `{scrollY, scrollHeight, viewportHeight, atTop, atBottom}`. `select` → `selected: string[]`. `tabs` → `tabs: [{index, url, title, active}]`. `text` → `{text, truncated}` (20k cap).
- `type` **refuses sensitive fields inside the driver**, with error `sensitive field (...): take over to type this yourself`. This is defence in depth behind 2B's approval policy.
- Navigation guard: during goto, click, type, press, back and select, Document requests are intercepted (CDP `Fetch`, documents only). Blocked targets, including redirects and link clicks to private IPs, fail and the tab returns to the previous page. A popup opened by a click becomes the active tab.
- Active tab: the visible tab. If several tabs are visible, the driver uses the one it last used (`~/.dllm/bdrv-state.json`).
- Chrome flags: CONTRACTS.md set, plus `--password-store=basic`, `--disable-features=Translate,BackForwardCache` (bfcache made `back` hang over CDP) and the crash-bubble flags.

## Open issues
- The first `bdrv` call launches Chrome and takes 9 to 17 s. Chrome cannot be in the snapshot because the SDK starts Xvfb after create. **2B should send a warm-up `bdrv {cmd:'tabs'}` right after creating the desktop.**
- The `@e2b/desktop` default resolution is 1024x768. Pass `resolution:[1280,800]` at create (plan section 9); that is 1A/2B code, not the template.
- During cleanup I killed one running sandbox tagged `app:'dllm-chat-dev'`, id `i8kcn474v3z2b903ux2dl`. It had no `kind`; all of mine carried a `kind:'verify-*'` tag, so it may have belonged to another workstream's live test. If someone's test died around 2026-12-02 00:05 UTC, this was the cause.
- Vite starter uses TypeScript 7 (what `create-vite@9.4` scaffolds). If the agent installs packages whose types need TS 5-only options, `check` may need adjusting.

## Requests for other workstreams
- **1A:** set env defaults `E2B_TEMPLATE_VITE=dllm-vite-react`, `E2B_TEMPLATE_DESKTOP=dllm-desktop`. Optionally pin a build as `name:<tag>`. Create desktops with `resolution:[1280,800]`.
- **2A:** dev log is at `VITE_TEMPLATE.logFile` (`/home/user/.dllm/vite.log`), the check command is `npm run check`, and the restart command is `VITE_TEMPLATE.devCommand`. All are exported from `@/lib/sandbox/templates`.
- **2B:** send the warm-up call above. Read `screenshot.data`. Nameless links show `path="/…"`. Snapshot lines with `-> domain` mark cross-domain links.
