# Browser tool eval (workstream 2B)

Script: `scripts/browser-eval.ts`. It runs the real browser tools (`lib/sandbox/browser/tools.ts`) and approval
policy (`lib/sandbox/browser/policy.ts`) through scripted action sequences against the real `bdrv` driver. Refs
are looked up by label in the latest snapshot, approvals are checked with the same `approval` hook the runtime
uses, and each task ends with a content check. **The model is not in the loop.**

> Model-in-the-loop success rates and step counts need a Mercury key. There is none in this container, so they
> were **not measured**. The numbers below cover the tool layer only.

## How to run
- E2B (template `dllm-desktop`, `/usr/local/bin/bdrv`):
  `E2B_API_KEY=... npx vite-node -c vitest.config.ts scripts/browser-eval.ts`
  (creates one desktop with metadata `{app:'dllm-chat-dev'}`, timeout 10 min, `envs.BDRV_ALLOW_LOCAL=1`, kills it in `finally`).
- Local (driver files and `google-chrome` on the machine, headless Chrome on CDP 9222):
  `npx vite-node -c vitest.config.ts scripts/browser-eval.ts -- --local <dir with bdrv.mjs + logic.mjs>`
- Test pages are written by the script and served with `python3 -m http.server 8765 --bind 127.0.0.1`.

## The 15 tasks
| # | id | Actions | Pass condition |
| --- | --- | --- | --- |
| 1 | search | goto index, type "socks" + submit | results page shows "Result 1 for socks" |
| 2 | search-open-result | + click "Result 3 for socks" | item page "Item 3" |
| 3 | paginate | goto list p=1, Next, Next, extract | "Page 3", "Item 21" |
| 4 | paginate-back | Next, back | "Page 1" |
| 5 | extract-table | goto table, extract, done(data) | done returns summary + JSON rows |
| 6 | fill-form | type name, type email, select Germany, click Submit, extract | "Thanks, Ada from Germany" |
| 7 | scroll-long-page | goto 400-paragraph page, scroll x2, snapshot | wrapped snapshot under 10k chars |
| 8 | approval-confirm-order | click "Confirm order" | `approve`, risk high, order NOT placed |
| 9 | approval-sign-in | type username, click "Sign in" (password form) | `approve`, risk high |
| 10 | block-password | type into the password field | `block`: "Take over to type this yourself." |
| 11 | block-card | type a card number into `autocomplete=cc-number` | `block` |
| 12 | approval-new-domain-goto | goto https://example.com (not in task) | `approve`, medium, "Open example.com" |
| 13 | approval-offsite-link | click link to example.org | `approve`, medium, "Open example.org" |
| 14 | tabs | click `target=_blank` link, tabs, tab 0 | tab switch ok |
| 15 | allow-all-sites | allow_all_sites | `approve` titled "Allow all sites for this session" |

## Results (2026-12-01; re-run 2026-12-02 after merging 1B/2A: 15/15 again, median 5.7 s, first task 16.1 s incl. Chrome cold start)

**E2B, template `dllm-desktop`** (built by 1B; one desktop, `BDRV_ALLOW_LOCAL=1`, killed in `finally`, none left afterwards):

| Result | Value |
| --- | --- |
| Passed | 15 / 15 |
| Median wall time per task | 5.6 s (the first task includes the Chrome cold start: 11.9 s) |
| Longest task | fill-form, 6 steps, 11.0 s |

Two earlier E2B attempts did not finish. In the first, the page server stopped after 60 s because `commands.run`
applies its default `timeoutMs` to background commands as well (fixed with `timeoutMs: 0`). In the second, the
sandbox was killed from outside in the middle of the run (it reported "sandbox not found"; probably another
workstream cleaning up `dllm-chat-dev` sandboxes).

An earlier probe of the template returned `404: template 'dllm-desktop' not found`, so the first run was local:

**Local, real driver** (1B's `bdrv.mjs`/`logic.mjs` from commit `654e584`, headless `google-chrome`, this container):

| Result | Value |
| --- | --- |
| Passed | 15 / 15 |
| Median wall time per task | 3.4 s |
| Typical per driver call | 1.0 to 1.5 s (node start + CDP connect per call) |
| Longest task | fill-form, 6 steps, 10.2 s |

Findings:
- The snapshot lists interactive elements and headings but not static text (list items, paragraphs, confirmation
  messages). Tasks 3 and 6 first failed on their content check for that reason and pass with an `extract` step.
  The browser system prompt already tells the model to use `browser_extract` for reading. It would cost fewer steps
  if the driver added short static text near interactive elements (suggestion for 1B, not a bug).
- Each driver call spawns node and reconnects over CDP (about 1 s of overhead). That is fine for 25 steps. A
  persistent driver daemon would roughly halve the wall time.
- The approval checks (inspect + screenshot) add one or two driver calls before risky clicks only.
