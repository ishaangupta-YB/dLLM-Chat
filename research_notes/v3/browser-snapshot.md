# Browser snapshot method (spike, workstream 1B)

## Decision
The snapshot comes from **our own injected collector** (`collectSnapshot` in `lib/sandbox/browser/driver/bdrv.mjs`), not Playwright `ariaSnapshot()`. Formatting and capping happen in Node (`logic.mjs`, unit tested).
Reasons:
- Refs have to be stamped on the DOM (`data-dllm-ref="eN"`) so that `click`/`type` can resolve them in a later process via `[data-dllm-ref=eN]`. `ariaSnapshot()` produces no stable handles that survive across separate CDP connections.
- An interactive-first tree is about 3 to 5 times smaller than a full aria tree on news pages.

## What a snapshot contains
- A header line: `# <title> (<url>)`.
- Landmarks (banner, navigation, main, contentinfo, complementary, named forms, dialog, menus, tablists, toolbars) as indented group lines. Groups with no children are dropped.
- Headings with their level (`- heading "Top stories" [level=2]`), for context.
- Visible interactive elements, each with a ref: links, buttons, inputs, selects (value plus up to 15 options), textareas, `[role=button|link|checkbox|tab|menuitem|option|switch|…]`, contenteditable, `[onclick]`, and `tabindex>=0` elements that have text. The line shows the accessible name (aria-labelledby, aria-label, label, text, img alt, descendant title), value or placeholder (password values masked as `••••`), and states `[checked] [selected] [expanded|collapsed] [disabled] [required]`. Links to another domain get `-> domain`. Nameless links get `path="/…"`.
- Descendants of a link or button are not repeated (they make up its name).
- Refs are reused across snapshots on the same document. New elements continue the numbering. The attribute stays on the element, so refs still resolve after scrolling (verified on all three pages below).
- Cap: 24,000 characters (about 6k tokens). If the whole page exceeds the cap, the snapshot falls back to a window around the viewport (3, then 2, then 1.25 screens below) and adds a `# more below` hint with `truncated:true`.

## Measurements (live, dllm-desktop sandbox, 1280x800, 2026-12-01)
| Page | Chars | ~Tokens (chars/4) | Refs | Truncated | Snapshot time | Ref after 2 scrolls |
| --- | --- | --- | --- | --- | --- | --- |
| https://news.ycombinator.com | 7,354 (7,572 with upvote names) | ~1.9k | 199 | no | 0.54 s | resolves |
| https://en.wikipedia.org/wiki/Web_browser | 20,752 | ~5.2k | 500 | no | 0.66 s | resolves |
| https://www.bbc.com/news | 12,204 | ~3.1k | 118 | no | 0.87 s | resolves |

All three are under the 24k-character / 6k-token target without the windowed fallback.

## Tuning applied
- HN upvote arrows and the logo link had no name. The collector now uses a descendant `title`/`aria-label`, and the formatter shows `path=` for links that are still nameless.
- Same-domain links omit the domain to save tokens. The `inspect` command returns the full `href` and `hrefDomain` for policy decisions.

## Known limits
- Same-origin iframes and canvas content are not walked. Closed shadow roots are invisible (open ones are walked).
- Click handlers attached with `addEventListener` on plain divs are invisible unless the element has a role, `tabindex` or `onclick`.
- Wikipedia is at about 85% of the cap. Very link-heavy pages (e.g. a long reference list) will hit the windowed fallback, which is the intended behaviour.
