# T2: KB chip touch card and diffusion canvas lock

## Changes
1. `components/kb/citation-chip.tsx`: the hover card is now controlled. When `(pointer: coarse), (hover: none)` matches, open requests (the focus a tap causes) are ignored and the card is closed on click, so a tap opens the viewer only. Desktop hover, keyboard focus and Enter behave as before.
2. `lib/chat/frame-player.ts`: the player locks on `end()` (stream finish). `push()` after `end()` is ignored (late or out-of-order frames, including a late p=1), and a second `end()` is a no-op. The p=1 frame is held outside the noisy queue, so a noisy frame can never replace it. Noisy frames queued before the end still play out before the clean text, as `tests/unit/streams.test.ts` requires. `use-chat-controller.ts` needed no change.

## Tests
- New `tests/unit/kb-ui-frame-player.test.ts` (4 tests): late noise cannot replace p=1; pushes after end are ignored; last frame wins without p=1; second end() ignored.
- `tests/e2e/kb-ui.spec.ts` mobile test: taps the chip (`tap()` on coarse pointers, `click()` otherwise), asserts the viewer is open and no `kb-citation-card` remains on coarse pointers. The Chromium "Unable to preventDefault inside passive event listener" console message from touch emulation is allowed in that test only.

## Results
- tsc: clean. eslint on changed files: clean.
- vitest: 1036 passed, 1 failed in the full run; the failure was `kb-rlm-vm` "catches out-of-memory..." (5 s timeout under load, unrelated to my files). `kb-ui-frame-player` and `streams` pass (9/9 on their own run).
- e2e `kb-ui.spec.ts` + `ui.spec.ts` (desktop + mobile): 20 passed, 3 failed. The 3 failures are the real-API tests in `ui.spec.ts` (:70, :116, :129). `/api/chat` returns 500 in this environment: `lib/agents/computer-agent.ts` throws "path argument must be of type string ... Received an instance of URL". Turbopack dev would not start in the worktree (the `node_modules` symlink resolves outside the root), so the dev server ran with `next dev --webpack`, which breaks that import. None of my files are involved. I did not run an unmodified-checkout baseline; the server-side cause above explains the failures independently. The stubbed late-noise test passes.

## Open issues
- Real-API `ui.spec.ts` tests should be rerun under Turbopack (needs a real `node_modules` or a worktree-root fix).
