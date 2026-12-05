# Recursive Language Models (RLMs): method, two reference implementations, and a browser RLM runtime design for dLLM Chat

Scope note: primary sources read for this note are (a) the arXiv paper, version **v3 dated 11 May 2026** (HTML at https://arxiv.org/html/2512.24601), (b) the author blog (https://alexzhang13.github.io/blog/2025/rlm/), (c) the official code https://github.com/alexzhang13/rlm (cloned at commit `e11f1a8`, 21 Nov 2026), (d) the owner's **rlm-ig** at `/home/user/ishaangupta-yb/rlm-ig` (HEAD `a072658`, upstream https://github.com/ishaangupta-yb/rlm-ig), (e) **Matryoshka** at `/home/user/yogthos/matryoshka` (HEAD `ccf3ca0`, package `matryoshka-rlm` v0.2.39, upstream https://github.com/yogthos/Matryoshka), (f) npm registry metadata pulled with `npm view`/`npm pack` on 5 Dec 2026, (g) quickjs-emscripten and SES READMEs from GitHub, (h) MDN content from the mdn/content GitHub repo. docs.inceptionlabs.ai and developer.mozilla.org could not be fetched through WebFetch in this session (DNS blocked); Mercury facts come from the app's own model registry (`/home/user/dLLM-Chat/lib/models.ts`, which says it was verified against live `/v1/models` on 2026-11-24) and the task brief.

## 1. The RLM method (arXiv 2512.24601): mechanism, prompts, benchmarks, results, cost, failure modes, limitations

### Takeaway
An RLM stores the whole prompt as a variable in a persistent REPL, shows the root model only constant-size metadata (type, length, prefix, chunk lengths) plus truncated stdout, and lets it write code that slices the variable and calls sub-LMs (`llm_query`) or sub-RLMs (`rlm_query`) programmatically inside loops; it stops when the model emits `FINAL(...)`/`FINAL_VAR(var)`. With GPT-5 (root) + GPT-5-mini (sub-calls) it beats base models, compaction, CodeAct+BM25 and coding agents on CodeQA, BrowseComp-Plus (6–11M tokens), OOLONG and OOLONG-Pairs at comparable median cost, but with long-tailed cost/latency and model-dependent failure modes (sub-call explosions, ignoring computed answers, brittle FINAL detection).

### Cited Findings
**Mechanism**
- Definition: "an RLM initializes a Read-Eval-Print Loop (REPL) programming environment in which [the prompt] is set as the value of a variable"; the model gets "general context about the REPL environment (e.g., the length of the string)" and writes code that "peeks into and decomposes" it, invoking the LLM itself "on as many slices of the input as necessary." — [arXiv 2512.24601v3 §1](https://arxiv.org/html/2512.24601)
- Algorithm 1: `state ← InitREPL(prompt=P); state ← AddFunction(state, sub_RLM_M); loop { code ← LLM_M(hist); (state, stdout) ← REPL(state, code); hist ← hist ‖ code ‖ Metadata(stdout); if state[Final] is set return state[Final] }`. The first iteration sees "only (constant-size) metadata about the user prompt, like its length, a short prefix, and how to access parts of it." — [paper §2](https://arxiv.org/html/2512.24601)
- "Only (constant-size) metadata about stdout, like a short prefix and length, is appended to [the root]'s history… This is key: it forces [the model] to rely on variables and sub-calls to manage long strings instead of polluting its window." Iterations are capped "at any level of recursion" in practice. — [paper §2 + footnote 1](https://arxiv.org/html/2512.24601)
- Three design choices that distinguish RLMs from a "deceptively similar" agent (Algorithm 2): (1) a **symbolic handle** to the prompt instead of putting it in the context window; (2) the answer is built in a REPL variable, not generated via a `Finish` action (so outputs can exceed the window); (3) **symbolic recursion**: code can call the sub-LM inside arbitrarily large loops over programmatically constructed slices, rather than only "a few explicitly verbalized" sub-calls. — [paper §2](https://arxiv.org/html/2512.24601)
- Implementation: Python REPL; "all tools, including sub-LM or sub-RLM calls, are available as modules"; final answer "can be from either a variable in the REPL, or from the LLM itself"; printed output "is truncated to prevent overflowing the context too quickly." — [paper §2](https://arxiv.org/html/2512.24601)
- Recursion depth: depth 0 = no sub-calls; depth 1 = sub-LLM calls (`llm_query`); depth >1 = sub-RLM calls (`rlm_query(context, query)`, which spawns a full REPL loop and "automatically falls back to llm_query" when max depth is reached). Default in results is depth=1; GPT-5 root used GPT-5-mini for recursive calls. — [paper §3.2 and App. C.1 (1c)](https://arxiv.org/html/2512.24601)
- Final-answer protocol (prompt text): "you MUST provide a final answer inside a FINAL function when you have completed your task, NOT in code… 1. Use FINAL(your final answer here)… 2. Use FINAL_VAR(variable_name) to return a variable you have created in the REPL." Code is fenced as ```` ```repl ````. — [paper App. C.1 (1a)](https://arxiv.org/html/2512.24601)
- System prompt content (GPT-5): context type/total length/chunk lengths are templated in; `llm_query` is described as handling "around 500K chars"; the prompt strongly encourages sub-calls ("strongly encouraged to use as much as possible"), says "Make sure to explicitly look through the entire context in REPL before answering," and gives worked examples (magic number in first 10,000 chars; iterate book sections keeping a running buffer; split ~1M chars into 10 chunks and aggregate; split on Markdown headers then summarize and aggregate). — [paper App. C.1 (1a)](https://arxiv.org/html/2512.24601)
- Model-specific prompt diffs: Qwen3-Coder needed an added warning "Be very careful about using `llm_query` as it incurs high runtime costs. Always batch… (aim for around ~200k characters per call)… better to split into chunks of 5 and call llm_query on each chunk (200 calls total) rather than making 1000 individual calls"; without it "the model will try to perform a subcall on everything, leading to thousands of LM subcalls for basic tasks." The Qwen3-8B prompt states a ~32k-token window and asks for ~10k–15k chars per call. — [paper App. C.1 (1b), (1d)](https://arxiv.org/html/2512.24601)

**Benchmarks**
- S-NIAH (50 single-needle tasks, constant complexity), BrowseComp-Plus 1K docs (150 sampled multi-hop deep-research questions, 6–11M tokens; gold/evidence docs guaranteed present), OOLONG trec_coarse (semantic labeling + aggregation, linear complexity, 131K tokens), OOLONG-Pairs (pairwise aggregation, quadratic, F1, 32K tokens), LongBench-v2 CodeQA (multi-choice repo understanding, 23K–4.2M tokens). — [paper §3.1, Table 1](https://arxiv.org/html/2512.24601)

**Quantitative results (Table 1, GPT-5 root with GPT-5-mini sub-calls; score / mean cost)**
- Base GPT-5: CodeQA 24.0* ($0.13), BrowseComp+ 0.0* (context overflow), OOLONG 44.0 ($0.14), OOLONG-Pairs 0.1 ($0.16). — [paper Table 1](https://arxiv.org/html/2512.24601)
- CodeAct+BM25: 22.0* / 51.0 ($0.71) / 38.0 ($0.61) / 24.7 ($0.75). Compaction agent: 58.0 ($1.31) / 70.5 ($0.57) / 46.0 ($0.13) / 0.1. — [paper Table 1](https://arxiv.org/html/2512.24601)
- OpenCode + context offloading: 64.0 / 94.0 / 52.0 / 4.8. Claude Code (Opus 4.1) + context offloading: 62.0 ($1.25) / 84.0 ($2.03) / 48.0 ($0.98) / 6.5 ($2.99). — [paper Table 1](https://arxiv.org/html/2512.24601)
- RLM depth 0: 58.0 ($0.18) / 88.0 ($0.44) / 36.0 ($0.37) / 43.9 ($0.69). Depth 1: 62.0 ($0.11) / 91.3 ($0.99) / 56.0 ($0.43) / 58.0 ($0.33). Depth 2: 66.0 / 92.0 / 56.5 ($1.10) / 65.5. Depth 3: 58.0 / 92.0 / 58.0 / 76.0 ($0.39). — [paper Table 1](https://arxiv.org/html/2512.24601)
- Qwen3-Coder-480B: RLM depth 0 beats sub-calling variants on CodeQA (66.0 vs 56.0 at depth 1); deeper recursion often hurts (OOLONG depth 2 = 26.0 vs depth 1 = 48.0) because "Qwen3-Coder… often makes syntax errors… and having sub-RLM calls propagates this issue to sub-calls." — [paper Table 1, §5](https://arxiv.org/html/2512.24601)
- Abstract: GPT-5 RLM beats compaction by a median 26%, CodeAct with sub-calls by 130%, and Claude Code by 13% across evaluated benchmarks; RLM-Qwen3-8B beats Qwen3-8B by a median 28%. — [paper abstract (math values from HTML alttext)](https://arxiv.org/html/2512.24601)
- BrowseComp-Plus: linearly extrapolated cost for GPT-5-mini ingesting 6–11M tokens is $1.50–$2.75 vs RLM(GPT-5, depth=1) average $0.99, which "outperforms both the compaction and retrieval baselines by over 29%". OOLONG: RLM(depth=1) beats base by 28.4% (GPT-5) and 33.3% (Qwen3-Coder); OOLONG-Pairs base F1 ≤0.1% vs RLM 58.0% / 23.1%. — [paper §4 Observation 1](https://arxiv.org/html/2512.24601)
- "The REPL is necessary for handling long inputs, while the recursive sub-calling… provides strong benefits on information-dense inputs"; without sub-calls the model "is forced to use keyword heuristics." — [paper §4 Observation 2](https://arxiv.org/html/2512.24601)
- BrowseComp-Plus scaling (20 queries, growing doc counts): "Only the iterative methods (RLM, ReAct) maintain reasonable performance at 100+ documents"; RLM cost scales log-linearly. — [paper App. D, Fig. 7](https://arxiv.org/html/2512.24601)
- LongCoT-mini: GPT-5.2 base 38.7 vs RLM depth 1 50.6 vs RLM + decomposition hints 65.6 (a 69.5% relative gain). — [paper Table 2](https://arxiv.org/html/2512.24601)
- Training: RLM-Qwen3-8B was fine-tuned on 1,000 filtered trajectories (from 2,250 candidates on LongBenchPro; 48 H100-hours); 16% of teacher turns misused FINAL and 13% misused FINAL_VAR and had to be programmatically fixed. — [paper App. A](https://arxiv.org/html/2512.24601)
- Blog (Oct 2025, earlier experiment): RLM(GPT-5-mini) beat GPT-5 on OOLONG 132k by "over 34 points (~114% increase)", and was cheaper at the median. — [author blog](https://alexzhang13.github.io/blog/2025/rlm/)

**Cost / latency**
- "The median RLM run is cheaper than the median base model run, but more expensive on average due to outlier trajectories"; costs are "long-tailed, high-variance". — [paper §4 Observation 4, App. F.2](https://arxiv.org/html/2512.24601)
- "All LM calls are blocking / sequential"; 95th-percentile runtimes are "extremely long… mainly due to sequential sub-LLM calls"; these "can be early-stopped with timeout logic" and improved "through asynchrony of LM calls." — [paper §4, App. F.2](https://arxiv.org/html/2512.24601)
- Blog: no prefix caching, blocking calls; "each query [can] range from a few seconds to several minutes." — [author blog](https://alexzhang13.github.io/blog/2025/rlm/)

**Observed failure modes**
- Over-calling: Qwen3-Coder made "hundreds to thousands of recursive sub-calls for a single simple task, while GPT-5 makes on the order of ten" (one sub-call per line on OOLONG, ~500 sub-calls on average for correct OOLONG rollouts). — [paper App. E, F.1](https://arxiv.org/html/2512.24601)
- Discarding computed answers / verification loops: on OOLONG-Pairs, Qwen3-Coder built the right answer in a variable, then re-verified and regenerated 5 times, and finally answered from its own generation instead of the variable — wrong. — [paper App. E.2](https://arxiv.org/html/2512.24601)
- Premature/garbled finals: "distinguishing between a final answer and a thought is brittle… the model [makes] strange decisions (e.g. it outputs its plan as a final answer)." — [paper App. B](https://arxiv.org/html/2512.24601)
- First decomposition matters; in-context example trajectories improve it "even if the example is unrelated". — [paper §5, Fig. 4](https://arxiv.org/html/2512.24601)
- Models with weak coding ability (Qwen3-8B) struggle; thinking models ran out of output tokens per call. One prompt does not fit all models. — [paper App. B](https://arxiv.org/html/2512.24601)

**Authors' stated limitations**
- Guardrails for RLMs are "highly under-explored"; RLMs "may lead to unintentional side-effects like exploding sub-call costs"; "asynchronous sub-calls and sandboxed REPLs can potentially significantly reduce the runtime and inference cost… but further contribute to this complexity." — [paper §7](https://arxiv.org/html/2512.24601)

**Official reference code (alexzhang13/rlm, commit e11f1a8)**
- `RLM(max_depth=1, max_iterations=30, max_budget=None, max_timeout=None, max_tokens=None, max_errors=None)`; timeout/token/error caps "return best answer if available"; at iteration exhaustion a `_default_answer` call is made. Environments: local, IPython, Docker, Modal, E2B, Daytona, Prime sandboxes; REPL exposes `llm_query`, `llm_query_batched`, `rlm_query`, `rlm_query_batched`, `SHOW_VARS`; there is an experimental `speculative_repl.py` ("spec-ptc adapter"). — [github.com/alexzhang13/rlm rlm/core/rlm.py, rlm/environments/](https://github.com/alexzhang13/rlm)

### Inferences
- The paper's results show *both* halves matter for a KB: the REPL/handle (depth 0) gives most of the gain on retrieval-like tasks (BrowseComp+ 88.0 at depth 0 vs 91.3 at depth 1), while programmatic sub-calls are what unlock aggregation tasks (OOLONG-Pairs 43.9 → 58.0 → 76.0). A KB chat will mostly be retrieval-like with occasional "across all my docs" aggregation, so depth 1 with optional depth 2 is the right default.
- BrowseComp-Plus is the closest analogue to a personal KB (offline corpus, multi-hop, 1K docs): CodeAct + BM25 got 51.0 vs RLM 91.3, i.e., a BM25 tool alone in a ReAct loop is much weaker than the REPL-over-corpus approach. This supports the owner's preference for RLM exploration with BM25/semantic search as primitives rather than as the pipeline.
- Most failure modes (sub-call explosion, ignoring variables, plan-as-final) are controllable by the runtime (budgets, batching primitives, `submit(var)` only, schema checks), not just by prompts.

### Gaps
- Exact S-NIAH numbers per length are only in Figure 1 (image); not extracted.
- v3 differs from v1 (Dec 2025) in tables; the note uses v3 numbers. No independent replications of the paper's numbers were found in this session.
- Per-figure runtime numbers (Figures 12–13) are images; no seconds-level latencies extracted.

## 2. rlm-ig (owner's implementation): architecture, sandbox, prompts, budgets, stopping, error handling, improvements, transferability

### Takeaway
rlm-ig is a production-grade Python RLM engine: a host-side agent loop talks to a model backend, a persistent REPL **subprocess** (stdlib-only worker shipped over stdin, JSON-over-pipe protocol) holds `context`, and REPL functions (`ask`, `ask_map`, `delegate`, `delegate_map`, tools, `submit`) are RPCs back to the host. Its main improvements over the paper are engine-side batching, parallel fan-out, run-wide reserved budgets with a graceful "partial" wrap-up, a pass-through guard against useless delegation, schema-validated `submit`, code-block repair, runaway-output and stall detection, and full JSONL tracing. Nearly all of this transfers to TypeScript; only the subprocess sandbox must be replaced.

### Cited Findings
**Architecture**
- Each turn: the model replies with a short note and exactly one fenced Python block; it runs; printed output plus last-expression value returns "cut in the middle if long". REPL API: `context`, `peek`, `grep`, `chunk`, `ask(prompt, data, schema=None)`, `ask_map(prompt, items, schema=None)`, `delegate(task, data, schema=None)`, `delegate_map`, user tools, `submit(value)`; all synchronous "so the model writes plain Python with no await." — [rlm-ig README "How a run works"](https://github.com/ishaangupta-yb/rlm-ig)
- System prompt is one fixed string shared by root and sub-agents; everything that varies (task, data summary, tools, schema, limits) goes in the first user message "so providers that cache prompt prefixes can reuse the same cached system prompt across the whole agent tree." — [src/rlm_ig/engine/prompts.py docstring](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/engine/prompts.py)
- The system prompt's "How to work" rules: look first (peek/slices/grep, never print all of a large value); "Let code do what code does exactly and for free: counting, filtering, parsing…"; use models only for reading; sub-models "know nothing about this conversation" so put everything in the call and request short structured answers (schema); check results, failed `*_map` items are falsy `Failed(...)`; "Submit the variable that holds the answer, submit(result), not a retyped copy… If the data does not contain the answer, say so… instead of guessing"; combine independent steps in one block. — [prompts.py SYSTEM](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/engine/prompts.py)
- Sub-model system prompt: "You are a component inside a larger program. Answer the request using only the material you are given… If the material does not contain what is asked for, reply exactly: NOT FOUND." Batched form wraps items as `<item index="n">` and requires "a single JSON array of exactly {n} elements"; invalid JSON gets one repair call. — [prompts.py ASK_SYSTEM/BATCH_JSON; run.py ask/ask_batch](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/engine/run.py)
- Opening message includes a `## Limits` section (turns, output chars per turn, ask capacity in chars, whether `delegate` is available at this depth). Each observation ends with a footer `[turn k of N · t s]` and, with ≤3 turns left, "finish up and call submit()". — [prompts.py opening/_footer](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/engine/prompts.py)
- The data summary (`describe`) gives type, size, line count, hints ("looks like JSON", "has markdown headings", delimited header), the first 600 and last 300 chars, or per-key sizes for dicts — the paper's "constant-size metadata". — [sandbox/worker.py describe()](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/sandbox/worker.py)

**Sandbox / REPL**
- Worker is "deliberately self-contained (standard library only)"; the host ships its source over stdin; wire format is length-prefixed UTF-8 JSON; "the host… never unpickles anything that comes back up." — [worker.py header](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/sandbox/worker.py)
- Starts in ~50 ms; "A runaway cell is interrupted without losing variables; a crashed worker is replaced" (SIGINT, then kill after 5 s; on crash the context is restored but "every other variable is gone"). `cell_timeout` default 120 s counts only compute, not waiting on sub-calls. — [README; sandbox/host.py run/_crashed](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/sandbox/host.py)
- "The REPL worker is an ordinary subprocess running as you. It is not a security boundary." Isolation option: `--sandbox docker` → `docker run --network none --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --memory 1g --pids-limit 256 --user 65534:65534`; `ask`/`delegate`/tools still work "because they run on the host." Credentials are not passed into the worker env. — [README Security; docs/security.md](https://github.com/ishaangupta-yb/rlm-ig/blob/main/docs/security.md)

**Budgets, recursion, stopping**
- Defaults: `max_usd` 5.00, `max_calls` 300 (all agents), `max_steps` 20 turns per agent, `max_depth` 2, `max_tokens` none, `timeout` none, `cell_timeout` 120 s, `output_limit` 8,000 chars, `ask_batch` 16 items, `ask_batch_chars` 24,000. — [README Limits; config.py](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/config.py)
- "A call is reserved against the budget before it is made, so parallel agents cannot overshoot together." Ledger checks calls, USD, tokens and wall-clock. — [budget.py Ledger.reserve](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/budget.py)
- Graceful degradation: at `max_steps` the agent gets one extra turn with "You are out of turns. Reply with one final ```python block that calls submit(...) with the best answer you can build from the variables you already have. Do not start new work." When budget is spent, **only the root** gets one grace call ("say in the answer if it is incomplete"); sub-agents fail upward. Result status `ok | partial | failed`; CLI exit 0/2/1. — [engine/agent.py _loop; prompts.LAST_CALL/BUDGET_SPENT](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/engine/agent.py)
- Hard stop: "`timeout` is checked between model calls… A hard stop at `timeout * 1.5 + 30` seconds ends the run as failed." — [docs/concepts.md](https://github.com/ishaangupta-yb/rlm-ig/blob/main/docs/concepts.md)
- Pass-through guard: `delegate` is refused if the data handed down is ≥80% of the agent's own context (when own context ≥20,000 chars): "which only moves the problem down a level. Narrow it first… If one pass over everything really is what you want, pass whole=True." At max depth, `delegate` raises "sub-agents are not available at this level." — [agent.py GUARD_RATIO/_delegate/_check_depth](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/engine/agent.py)
- Prose handling: no code block → reminder; two consecutive prose replies (or prose on the final turn) are accepted as the answer when no schema is required. — [agent.py _loop](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/engine/agent.py)
- Schema: `submit` is validated; failure returns errors with "Your variables are intact. Fix the value and call submit() again." — [prompts.schema_feedback](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/engine/prompts.py)

**Error handling and robustness**
- Engine batching: `ask_map` groups small same-prompt items into shared calls (an item larger than half the batch budget keeps its own call); a failed batch falls back to per-item calls; per-item failures return as `Failed`, and if *all* items fail it raises so "a spent budget or a dead backend is impossible to overlook." "ask_map over 300 short records becomes about 20 calls." — [agent.py _batches/_collect; README](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/engine/agent.py)
- Two semaphores (request slots, agent slots); a parent releases its agent slot while waiting on children "so a deep tree can never starve itself." — [engine/run.py](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/engine/run.py)
- Code-block repair (strip stray markup, close unclosed fences) only when the code would not compile; runaway detection: reply >80,000 chars or a tail of ≥600 chars of one repeated unit; Claude Code stall detection: 90 s of keep-alives only → session rebuilt from transcript. — [text.py extract_code_with_repairs/looks_runaway; models/claude_code.py](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/text.py)
- Measured (Haiku 5.5 root+sub via Claude Code): planted-line needle in 488 KB: exact, 5–7 s, 2–4 calls; 300 tickets classified 296/300 correct, 23 s, 22 calls, $0.028 (with `ask_batch=1` it took >3 min and hit the 300-call cap); 6-document per-department aggregation: exact, 18 s, 16 calls. — [README "What to expect"](https://github.com/ishaangupta-yb/rlm-ig)
- Stated limits: "Answers can still be wrong. The model decides what to read"; "A sub-agent cannot see its parent's variables"; small models sometimes reply without a code block. Prompt injection from loaded data is called out in docs/security.md ("Keep tools few, narrow and read-only"). — [README Known limits; docs/security.md](https://github.com/ishaangupta-yb/rlm-ig/blob/main/docs/security.md)

### Inferences
- Improvements over the paper: async/parallel sub-calls (paper's #1 runtime complaint), automatic batching (directly addresses the Qwen "thousands of sub-calls" failure without relying on prompt warnings), `submit(variable)` + schema (addresses "plan as final" and "answer from generation instead of variable"), reserved budgets + grace turn (addresses exploding cost and partial-answer loss), pass-through guard (prevents recursion that does no work), and full output on observation (clipped at 8,000 chars) instead of the paper's prefix-only metadata.
- Directly transferable to TS/browser: the prompts (rewritten for JS), the one-block-per-turn protocol, `describe()`-style summaries, the Ledger (reserve-before-call), `ask_map` batching algorithm, `Failed` sentinels, grace turn, pass-through guard, runaway detection, footer turn counter, event/trace schema. Not transferable: the subprocess/Docker sandbox, pickled sessions, Python stdlib inside the REPL, MCP/host tools with credentials.
- rlm-ig's choice of synchronous REPL functions (no `await`) is a deliberate usability decision worth preserving in the browser; it constrains the sandbox choice (see §4).

### Gaps
- No published accuracy benchmarks on the paper's datasets; README measurements are from the author's dev sandbox with one model.
- I did not read every backend adapter or session/trace module in full; claims are limited to the files cited.

## 3. Matryoshka: constrained DSL (Nucleus), handles, results, safety model, claims

### Takeaway
Matryoshka (`matryoshka-rlm` 0.2.39, TypeScript) implements RLM with a **constrained S-expression DSL ("Nucleus")** executed by a logic engine ("Lattice") rather than arbitrary code, keeps results server-side as **named handles** in in-memory SQLite (sql.js + FTS5) and shows the LLM only stubs like `$grep_error: Array(1000) [preview...]`, and ends with `<<<FINAL>>>…<<<END>>>` (with `FINAL_VAR(name)` expansion). It ships BM25, TF-IDF "semantic", fuzzy search and RRF fusion as primitives, sub-LLM calls inside `map`/`filter` lambdas, recursive `rlm_query`/`rlm_batch`, and an FSM loop with stuck/repeat detection, error caps, compaction and partial-answer aborts. Its token-savings claims are self-reported.

### Cited Findings
**Approach**
- "Unlike traditional approaches where an LLM writes arbitrary code, RLM uses Nucleus—a constrained symbolic language based on S-expressions… parsed, type-checked, and executed by Lattice." Claimed benefits: "Reduced entropy", "Fail-fast validation", "Safe execution - Lattice only executes known operations, no arbitrary code", "Small model friendly - 7B models handle symbolic grammars better than freeform code." — [Matryoshka README](https://github.com/yogthos/Matryoshka)
- Pipeline: parser (`lc-parser.ts`) → type inference → constraint resolver → solver (`lc-solver.ts`); miniKanren used for classification/filtering. — [README "The Lattice Engine"](https://github.com/yogthos/Matryoshka)
- System prompt (Nucleus adapter): "One S-expression per turn. Compose multi-step strategies with (seq …)"; primitives `(grep)`, `(lines S E)`, `(chunk_by_size|lines|regex)`, `(filter RESULTS (lambda x …))`, `(map …)`, `(count)`, `(sum)`, `(llm_query "...{items}" (items RESULTS))`, `(rlm_batch …)`, code-graph ops; "BATCH heavily — one llm_query over a whole chunk beats one-per-item"; answer `<<<FINAL>>>answer<<<END>>>` or `FINAL_VAR(name)`. — [src/adapters/nucleus.ts](https://github.com/yogthos/Matryoshka/blob/main/src/adapters/nucleus.ts)
- Search primitives: `(grep)`, `(fuzzy_search q N)`, `(bm25 q N)`, `(semantic q N)` = "TF-IDF cosine similarity search" (not neural embeddings), `(fuse …)` = Reciprocal Rank Fusion, `(dampen …)` halves scores lacking query-term overlap, `(rerank …)` = Q-value reranking that "learns which lines are useful across turns". BM25 uses k1 = 1.2. — [README DSL reference; src/logic/bm25.ts; src/logic/semantic.ts](https://github.com/yogthos/Matryoshka/blob/main/src/logic/semantic.ts)
- Sub-LLM: `llm_query` with `{name}` placeholders; `(one_of "low" "medium" "high")` validates responses; `(calibrate)` asks the model to set a consistent scale over all N items; `llm_batch` collapses N suspensions into one ("~92% round-trip reduction on N=12, ~99% on N=100"). — [README "Chunking and Sub-LLM Recursion"](https://github.com/yogthos/Matryoshka)
- Recursion: `rlm_query` spawns a child Nucleus session that sees the resolved handle as its document ("NOT a JSON-stringified prompt blob"); `rlm_batch` per item with per-item error strings; concurrent pool `maxConcurrentSubcalls` default 4 (sequential under MCP). `subRLMMaxDepth` default 0, clamped to `ABSOLUTE_MAX_SUB_RLM_DEPTH = 5`. — [README; src/rlm.ts lines ~485–585](https://github.com/yogthos/Matryoshka/blob/main/src/rlm.ts)
- Multi-document: `(context N)` selects a document; "Per-doc line numbers come back, so the LLM can cite 'doc 0 line 4, doc 2 line 2' with confidence rather than inventing absolute offsets across a concatenation." — [README "Multi-Context Loading"](https://github.com/yogthos/Matryoshka)

**Handles and results**
- "Results are stored in SQLite with FTS5… LLM receives descriptive handle references derived from the command (e.g., $grep_error…)… Operations execute server-side, returning new handles… Full data is only materialized when needed"; `lattice_expand` with limit/offset; `RESULTS` always points to the last result; `(show_vars)` lists bindings. — [README "In-Memory Handle Storage"](https://github.com/yogthos/Matryoshka)
- `FINAL_VAR(name)` is expanded from bindings, capped at 500,000 chars, and an unknown name produces `[FINAL_VAR error: unknown binding "_99". Available: …]` rather than passing text through. — [src/fsm/rlm-states.ts expandFinalVar](https://github.com/yogthos/Matryoshka/blob/main/src/fsm/rlm-states.ts)
- Memo pad: `lattice_memo` stores arbitrary context as a handle; LRU, 100 memos / 10 MB. — [README "Memory Pad"](https://github.com/yogthos/Matryoshka)

**Loop control**
- Defaults: `maxTurns` 10; optional `maxTimeoutMs`, `maxChars` (cumulative sent+received), `maxErrors` (consecutive parse/exec errors), `compactionThresholdChars`; on abort returns `[aborted: REASON DETAIL]\n\nBest partial answer:\n<content>` — "completed work is never silently lost on abort." Hard cap of 3 consecutive LLM-client errors. Compaction defaults on at 20,000 chars (stated as a paper-conformance fix; reference impl uses ~75% of context) and stores the pre-compaction history as `_compaction_trace`. — [README "Resource Limits"; rlm.ts ~L555; rlm-states.ts](https://github.com/yogthos/Matryoshka/blob/main/src/fsm/rlm-states.ts)
- Stuck detection: repeated code → "Repeated code detected" feedback; output identical to last meaningful output, `[object Object]`, or "done"-only increments a counter; at ≥3 it auto-terminates with the last meaningful output **if it passes constraint verification**, otherwise resets and says "Try a completely different approach"; ≥3 consecutive no-code responses → return last output; a regex for computed answers (`total|sum|result|answer|count…: number`) can auto-terminate after turn 2. Failing that: "Max turns (N) reached without final answer." — [rlm-states.ts L656–L1066; rlm.ts L951](https://github.com/yogthos/Matryoshka/blob/main/src/fsm/rlm-states.ts)
- Paper-parity work is tracked as demos/benchmarks per phase: rlm_query, rlm_batch, multi-context, FINAL_VAR, resource limits, compaction (e.g., Phase 1 scenario: child `grep "^AUTH:"` over JSON-stringified chunks returned all zeros; passing handles as documents returns correct per-chunk counts). — [demos/phase1-rlm-query/scenario.ts](https://github.com/yogthos/Matryoshka/tree/main/demos)

**Safety model and claims**
- Safety claim is "Lattice only executes known operations, no arbitrary code" — [README](https://github.com/yogthos/Matryoshka). However, the codebase does use `new Function(...)` in the predicate compiler (`persistence/predicate-compiler.ts` L191), the constraint verifier (`constraints/verifier.ts` L359) and program-synthesis modules (`synthesis/*`, `logic/synthesis-integrator.ts`) — so safety relies on those compilers only emitting code from validated DSL/synthesis output. — [local grep of src/](https://github.com/yogthos/Matryoshka)
- Self-reported savings: handles "97%+ token savings" (15,000 tokens for 1,000 results vs ~50-token stub); memo pad 836K vs 57K tokens over a 30-message session ("93% savings"); MCP "80%+ token savings". No accuracy benchmark on OOLONG/BrowseComp is reported. — [README; skills/lattice/SKILL.md](https://github.com/yogthos/Matryoshka/blob/main/skills/lattice/SKILL.md)
- Dependencies include `sql.js` (SQLite in WASM), `@vscode/tree-sitter-wasm`, graphology, `repl-sandbox` (the FSM engine). — [package.json](https://github.com/yogthos/Matryoshka/blob/main/package.json)

### Inferences
- Matryoshka's best ideas for the browser are (1) **handles with stubs** — results live host-side and the model sees counts/previews, (2) **per-document coordinates** for citations, (3) `one_of`-constrained sub-LLM outputs, (4) built-in BM25/fuzzy/RRF fusion as first-class primitives, (5) explicit FSM with abort-with-partial. Its weak points for our case: a bespoke DSL that frontier models have never seen (costs prompt tokens and turns; the paper found even Python-native models misuse FINAL tags), heuristic auto-termination regexes that can end runs prematurely, and "semantic" that is lexical TF-IDF.
- The DSL vs code distinction is less about safety than it looks: Matryoshka itself compiles to JS in places, and a properly sandboxed JS interpreter gives equal isolation while keeping the model's native coding fluency.

### Gaps
- No independent verification of the 97%/93%/80% savings figures; they are author scenario measurements.
- I did not audit whether `predicate-compiler.ts`/`verifier.ts` can be reached with LLM-controlled strings (escaping correctness not verified).

## 4. Arbitrary code vs constrained DSL, and browser sandbox options (QuickJS-WASM, Worker+Function, SES, CSP iframes, Pyodide)

### Takeaway
Recommend **JavaScript code (not a DSL) executed in QuickJS compiled to WASM (`quickjs-emscripten` 0.32.0, RELEASE_SYNC variant, ~503 KB wasm) inside a dedicated Web Worker**, with all KB primitives implemented host-side (in the worker, outside the VM) and exposed as capability functions. QuickJS gives a VM with zero ambient authority (no fetch, no IndexedDB, no timers unless provided), memory/stack limits, an interrupt handler for CPU time, and deterministic globals; the worker gives `terminate()` as the last-resort kill switch. Worker+`new Function` is unsafe (same-origin IndexedDB/fetch reachable), SES cannot stop infinite loops or memory exhaustion by itself, and Pyodide costs ~13 MB.

### Cited Findings
- QuickJS: `quickjs-emscripten` 0.32.0 (MIT, modified 2026-02-16); `@jitl/quickjs-wasmfile-release-sync` 0.32.0 contains `emscripten-module.wasm` of 503,134 bytes; core package `quickjs-emscripten-core` 0.32.0. — [npm registry via `npm view`/`npm pack`](https://www.npmjs.com/package/quickjs-emscripten)
- QuickJS limits API: `runtime.setMemoryLimit(1024 * 640)`, `runtime.setMaxStackSize(1024 * 320)`, `runtime.setInterruptHandler(() => ++interruptCycles > 1024)`, `shouldInterruptAfterDeadline(Date.now() + 1000)`. — [quickjs-emscripten README](https://github.com/justjake/quickjs-emscripten)
- Async host functions: either return a `QuickJSDeferredPromise` (`context.newPromise()`) and call `runtime.executePendingJobs()` after resolving, or use Asyncify (`newAsyncContext`, `newAsyncifiedFunction`) so guest code calls async host functions synchronously. Asyncify caveats: "An asyncified WebAssembly module can only suspend to wait for a single asynchronous call at a time" and the asyncified build is "1M, 2x larger than the 500K of the default version" and slower. A quickjs-ng variant is also offered. — [quickjs-emscripten README "Promises", "Asyncify"](https://github.com/justjake/quickjs-emscripten)
- A higher-level wrapper `@sebastianwessel/quickjs` 3.1.0 exists (MIT, ~718 KB unpacked). — [npm registry](https://www.npmjs.com/package/@sebastianwessel/quickjs)
- SES: `ses` 2.3.1 (Apache-2.0, ~4.7 MB unpacked, published 2026-12-05). A guest in a Compartment after `lockdown()` "cannot initially perform any I/O" and "cannot measure the passage of time", **but** "can: execute for an indefinite amount of time, allocate arbitrary amounts of memory… in some JavaScript engines, observe the contents of the stack" (stack occluded on V8/SpiderMonkey, not JavaScriptCore); "every compartment shares one JavaScript agent" so availability/memory-exhaustion threats are not mitigated. — [npm `ses`; SES README "Security claims and caveats"](https://github.com/endojs/endo/blob/master/packages/ses/README.md)
- Pyodide: npm `pyodide` 314.0.8 (MPL-2.0, published 2026-12-02); tarball contains `pyodide.asm.wasm` 9,597,892 bytes, `python_stdlib.zip` 2,545,550 bytes, `pyodide.asm.mjs` 1,250,259 bytes (~13.4 MB before compression and before any extra packages). — [npm registry via `npm pack pyodide`](https://www.npmjs.com/package/pyodide)
- Worker CSP: "Workers are in general not governed by the content security policy of the document… To specify a content security policy for the worker, set a Content-Security-Policy response header for the request which delivered the worker script itself. The exception… if the worker script's origin is… data or blob… the worker does inherit the CSP of the document." — [MDN Using Web Workers (mdn/content)](https://github.com/mdn/content/blob/main/files/en-us/web/api/web_workers_api/using_web_workers/index.md); [MDN CSP "CSP in workers"](https://github.com/mdn/content/blob/main/files/en-us/web/http/reference/headers/content-security-policy/index.md)
- The paper itself flags "sandboxed REPLs" as future work, and rlm-ig states its own subprocess REPL "is not a security boundary" (Docker preset needed). — [paper §7](https://arxiv.org/html/2512.24601); [rlm-ig README Security](https://github.com/ishaangupta-yb/rlm-ig)

### Inferences
**Code vs DSL.** Paper evidence is for Python code; frontier models are far more fluent in JS/Python than in a new S-expression DSL. The runtime can capture the DSL's benefits (fail-fast validation, handles, small surface) by (a) parsing the JS with the QuickJS compiler before running (syntax errors returned immediately, no budget spent), (b) giving the VM *only* KB primitives (capability surface = DSL surface), and (c) returning handles/stubs. Keep a tiny "safe mode" fallback: if a model produces repeated syntax errors (the Qwen failure mode), switch the turn format to JSON tool-calls over the same primitives.

**Option comparison (security / startup / bundle / determinism):**
| Option | Security | Startup | Bundle | Determinism | Notes |
|---|---|---|---|---|---|
| QuickJS-WASM in Worker (recommended) | Strong: VM has no host APIs; memory+stack caps; interrupt handler; worker.terminate() backstop | Small: one ~0.5 MB wasm compile, then new runtime/context per run is cheap (not measured here) | ~0.5 MB wasm (sync) / ~1 MB (asyncify) | High: omit/seed Date & Math.random | Interpreted, slower than V8 JIT, but heavy lifting (BM25, regex, embeddings) runs host-side in native JS |
| Worker + `new Function` | Weak: same origin ⇒ IndexedDB/OPFS/Cache API (the whole KB, other chats), `fetch` to `/api/*` (exfil via the app's own model route), `importScripts`, nested workers. CSP on the worker script can block network but not storage | Instant | 0 | Low | Only acceptable for trusted code |
| SES Compartment in Worker | Good capability isolation, no I/O, no time; no CPU/memory limits (must rely on worker.terminate()); lockdown alters the realm | Fast (native JIT) | `ses` ~4.7 MB unpacked (bundled size smaller; not measured) | High (no time source) | Good second choice if QuickJS speed is a problem |
| Sandboxed iframe (`sandbox="allow-scripts"`, opaque origin) + CSP | Opaque origin blocks the app's storage; CSP can set `connect-src 'none'` | Fast | 0 | Low | Runs on a renderer thread; long loops need a worker inside the iframe; more plumbing (postMessage) |
| Pyodide in Worker | Same ambient-authority issue as Worker+Function (Pyodide exposes `js` module/FFI to worker globals unless stripped); no built-in CPU cap | Slow cold start (no reliable number found) | ~13.4 MB core | Medium | Only advantage: models' Python habits and paper prompts |

**Recommendation details.** Use the sync QuickJS build and expose async primitives as Promises; wrap each cell as an `async` function body so the model can write `await`, and auto-`await` top-level primitive calls during a lightweight AST pass if the model forgets — or alternatively keep rlm-ig's synchronous ergonomics with the Asyncify build, which works because all fan-out goes through single batched host calls (`llm_map`, `search_many`), so the "one suspension at a time" limit is not binding. Serve the sandbox worker script from its own path with a response-header CSP like `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'` (defense in depth: even a VM escape gets no network). Do not `postMessage` raw KB stores into the worker; give it read-only, chunked access through the host functions. Inject documents' text only as handles, never as globals.

### Gaps
- No measured numbers found for Pyodide cold-start seconds or QuickJS context-creation time in browsers; a quick in-app benchmark is needed (search returned no reliable figure: e.g., [python-wasm-benchmarks](https://github.qingwei-s.workers.dev/multiprocessio/python-wasm-benchmarks) provides tooling but no numbers in snippets).
- QuickJS vs V8 relative speed for typical cells was not measured.
- Whether sandboxed opaque-origin iframes run out-of-process in Chrome/Safari/Firefox was not verified.

## 5. KB primitives the sandbox should expose (with exact-span citations)

### Takeaway
Expose a small, read-only, handle-returning API whose every text-bearing result carries a stable span `{docId, start, end}` into a canonical extracted text (plus page/slide/bbox locators), so `cite()` can verify quotes byte-for-byte and the final answer can only reference spans the runtime has actually materialized.

### Cited Findings
- rlm-ig's primitives (`peek`, `grep` returning hits with `.start`, `.match`, `.snippet`; `chunk` on natural boundaries; `ask`/`ask_map` with schema; `delegate`; `submit`) are the minimal proven set. — [rlm-ig prompts.py SYSTEM](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/engine/prompts.py)
- Matryoshka adds `(lines S E)`, `(text_stats)`, `(bm25 q N)`, `(semantic q N)`, `(fuzzy_search q N)`, `(fuse …)` (RRF), `(dampen …)`, `(rerank …)`, `(context N)` multi-doc selection with per-doc line numbers, `(show_vars)`, `one_of` constraints on sub-LLM outputs, and handle stubs with `expand(limit, offset)`. — [Matryoshka README](https://github.com/yogthos/Matryoshka)
- The paper's prompts expose the corpus as `context` (string or list of documents) and template in "chunks of char lengths: {context_lengths}" — i.e., per-document sizes are given up front. — [paper App. C.1](https://arxiv.org/html/2512.24601)
- On BrowseComp-Plus the GPT-5 RLM probed the 1,000-doc list "with regex queries", launched sub-LM calls on a promising snippet (chunk 6), stored it in `answer6`, and verified with two more sub-calls before answering (cost $0.079). — [paper App. E.1](https://arxiv.org/html/2512.24601)

### Inferences
Proposed TypeScript surface (all `async` from the model's perspective; all results are handles with previews unless explicitly read):
- `kb.list({filter?, limit?})` → `[{docId, title, mime, chars, pages, addedAt, tags}]` (metadata only).
- `kb.outline(docId)` → headings/pages/slides tree with span ranges (from PDF outline, DOCX/PPTX structure, Markdown headings, HTML h1–h6).
- `kb.read(docId, {start,end} | {page} | {section})` → `Span` (text capped, e.g., 8–20k chars per call; larger reads return a handle).
- `kb.grep(regex, {docs?, window=120, limit=50})` → `Hit[]` (exact offsets, like rlm-ig `grep`).
- `kb.bm25(query, {docs?, k=20})`, `kb.semantic(query, {k=20})`, `kb.hybrid(query, {k, weights})` (RRF fusion like Matryoshka `fuse`) → `Hit[]` with chunk spans and scores.
- `kb.neighbors(span, {before=1, after=1})` → adjacent chunks (fixes "chunk boundary cut the answer").
- `kb.expand(handle, {offset, limit})` / `show(handle)` → materialize part of a handle (Matryoshka `lattice_expand`).
- `llm(prompt, spans | text, {schema?, oneOf?, effort?})` and `llm_map(prompt, items, {schema?})` → engine-batched sub-calls (rlm-ig `ask_map`); inputs must be spans/handles so the runtime can meter egress and attach span ids to outputs.
- `rlm(task, spans, {schema?})` / `rlm_map` → depth-limited sub-agent (rlm-ig `delegate` with its pass-through guard).
- `cite(docId, start, end)` or `cite(hit)` → returns a citation token (`[c7]`) after verifying the span exists; `quote(span)` returns the exact text for display.
- `submit({answer, citations, status?})` → schema-validated; every claim sentence may reference only issued citation tokens; runtime re-checks each quote against stored canonical text.
- `note(key, value)` / `vars()` → scratch memory and introspection (Matryoshka `show_vars`, official `SHOW_VARS`).
Span model: canonical text per document is stored once (normalized whitespace, NFC); every chunk/hit/citation is `{docId, start, end}` in that text plus a `locator` mapping to page/slide/bbox for UI highlighting. Sub-LLM outputs that extract facts should return `{value, span}` (request via schema) so extraction results stay citable.

### Gaps
- How each document type (scanned PDF, images via OCR, PPTX) maps to canonical text and locators is out of scope here (covered by other researchers presumably).

## 6. Loop / "stuck in the haystack" prevention: what the paper and repos do, and what to add

### Takeaway
The paper relies on iteration caps and prompt tweaks; the official code adds optional budget/timeout/token/error caps with "best answer" fallback; rlm-ig adds reserved run-wide budgets, per-agent turn caps with a countdown, a forced final turn, root-only grace on spent budgets, pass-through guard, runaway/stall detection and `partial` status; Matryoshka adds repeated-code and repeated-output detection, consecutive-error caps, compaction, and abort-with-best-partial. The browser runtime should combine all of these and add evidence-novelty tracking, egress budgets and a cited-answer verifier.

### Cited Findings
- Paper: iterations capped "at any level of recursion"; MRCRv2 training used max 20 RLM iterations; runaway runtimes "can be early-stopped with timeout logic". — [paper §2, App. A, App. F.2](https://arxiv.org/html/2512.24601)
- Official code: `max_iterations=30`, `max_budget`, `max_timeout`, `max_tokens`, `max_errors` (consecutive), each returning "best answer if available"; `_default_answer` on exhaustion. — [alexzhang13/rlm rlm/core/rlm.py](https://github.com/alexzhang13/rlm)
- rlm-ig: `max_steps` 20, `max_calls` 300, `max_usd` 5, `max_depth` 2, reserve-before-call, countdown footer, LAST_CALL/BUDGET_SPENT wrap-up, `partial` status, hard stop at `timeout*1.5+30`, pass-through guard at 80%, runaway reply detection. — [rlm-ig agent.py, budget.py, prompts.py, docs/concepts.md](https://github.com/ishaangupta-yb/rlm-ig/blob/main/src/rlm_ig/engine/agent.py)
- Matryoshka: `maxTurns` 10; repeated code feedback; repeated/unhelpful output counter ≥3 → terminate with verified last output or force "completely different approach"; ≥3 no-code replies → return last output; `maxErrors`, 3 consecutive LLM-client errors; `[aborted: …] Best partial answer:`; compaction at 20,000 chars with "Do NOT repeat completed work". — [Matryoshka rlm-states.ts](https://github.com/yogthos/Matryoshka/blob/main/src/fsm/rlm-states.ts)
- Failure evidence motivating these: repeated re-verification ×5 then a wrong generated answer (E.2); thousands of sub-calls (E.3); plan-as-final (App. B). — [paper App. B, E](https://arxiv.org/html/2512.24601)

### Inferences
Add, concretely:
1. **Layered budgets (reserve-before-call):** per question: root turns 12 (sub-agent turns 6), depth ≤1 by default (2 only on "all/every/compare across" intents), sub-LLM calls ≤150, model chars in+out ≤ e.g. 2M, **egress chars ≤ N** (privacy budget: total snippet characters sent to the server), wall-clock 90 s soft / 150 s hard, per-cell CPU 2 s via QuickJS interrupt handler, VM memory 64–128 MB.
2. **Progress/novelty detection:** maintain an *evidence ledger* — set of spans read, docs touched, citations issued, and new distinct hits. A turn with zero new spans/hits/variables and no new citations = "no progress". After 2 consecutive no-progress turns inject a nudge ("you have not found new evidence; try a different query or answer with what you have"); after 3, force the final turn.
3. **Duplicate-action detection:** hash normalized code (strip whitespace/comments) and normalized primitive calls `(fn, args)`; serve exact repeats from a result cache and tell the model "identical to turn k" (Matryoshka repeated-code rule) instead of re-running; repeated identical `llm()` prompts are cache hits (no egress).
4. **Fan-out guards:** engine batching for `llm_map` (rlm-ig), refuse >K items without `confirm: true` (prevents the per-line explosion), pass-through guard on `rlm()` (rlm-ig 80% rule), and sub-calls cannot call `rlm()` at max depth.
5. **Forced answer + partial reporting:** final turn prompt "submit from what you have; list what you searched and what is missing"; status `ok | partial | failed`; a `partial` answer must include the evidence ledger summary (queries tried, docs covered) shown to the user.
6. **Premature-answer guards:** reject `submit` with zero citations when the question is factual; reject when the answer text references no variable/citation produced by code (the E.2 failure); reject plan-like finals (heuristic: imperative future tense + no citations) with feedback; validate schema.
7. **Verification step (cheap with Mercury):** after `submit`, run one `llm_map` over (claim, cited span) pairs asking "SUPPORTED / NOT_SUPPORTED" with `oneOf`; unsupported claims are dropped or flagged; at most one repair turn.
8. **Runaway/stall:** rlm-ig's repeated-tail detector on streamed root output; abort a streaming call with no tokens for N s (diffusion models stream in blocks, so use a timeout rather than per-token cadence).
9. **UI cancel** propagates via AbortController to all in-flight sub-calls and `worker.terminate()`.

### Gaps
- No published empirical comparison of these stuck-detection heuristics; thresholds above are design proposals, to be tuned on a local eval set.

## 7. How a fast diffusion LLM (Mercury) changes the design

### Takeaway
Mercury removes the paper's main runtime cost (sequential, slow sub-calls): with ~1000 tok/s generation and a 1M-token mercury-3 window, the runtime can afford more root turns, parallel fan-out of sub-calls, and a mandatory verification pass, while the privacy constraint (send only minimal snippets) — not context size — becomes the binding limit.

### Cited Findings
- App model registry: `mercury-3` 1,000,000-token context, 131,072 max output; `mercury-2.5` 260,000 / 65,536; `mercury-2` 128,000 / 50,000; reasoning efforts `instant | low | medium | high`; code mode forces mercury-3 at `high` with 32,768 completion tokens. — [/home/user/dLLM-Chat/lib/models.ts (states it was verified against live /v1/models on 2026-11-24)](https://docs.inceptionlabs.ai)
- Throughput "~1000 tok/s" for Mercury is from the task brief; docs.inceptionlabs.ai was not reachable from this session to verify. — (task context)
- Paper: runtime dominated by "sequential sub-LLM calls"; "RLMs without asynchronous LM calls are slow." — [paper App. B, F.2](https://arxiv.org/html/2512.24601)
- Paper: depth-2/3 recursion helps information-dense tasks for strong models (OOLONG-Pairs 58.0 → 65.5 → 76.0 with GPT-5) but hurts error-prone models (Qwen3-Coder). — [paper Table 1](https://arxiv.org/html/2512.24601)
- rlm-ig notes turn latency, not REPL compute, is the bottleneck ("A turn through Claude Code takes about 1 to 3 seconds… a cell that scans 100 MB of text takes well under a second"). — [rlm-ig README](https://github.com/ishaangupta-yb/rlm-ig)

### Inferences
- **Root model:** mercury-3 at `medium` (escalate to `high` after a no-progress turn or on aggregation intents); **sub-calls:** mercury-3 or mercury-2.5 at `instant`/`low` — they are extraction/classification calls (rlm-ig's "component inside a larger program" prompt).
- **Parallel fan-out by default:** concurrency 6–8 through the app's server route; batch small items (rlm-ig `ask_map` algorithm, ~24k chars per batch) to cut request overhead. Rate limits for Inception's API are unknown here and must cap concurrency.
- **Spend latency on quality:** the 1–3 s per turn assumption shrinks, so allow a verification pass and an extra exploration turn by default; keep wall-clock caps because tails (paper) remain.
- **Big window ≠ big snippets:** although mercury-3 accepts 1M tokens, the privacy design should keep each sub-call to the minimal spans (e.g., ≤8–16k chars) and meter egress per question. Optionally, a user setting can allow "send larger sections" for higher recall on aggregation tasks.
- **Prompt-prefix stability:** keep one fixed system prompt for root and sub-agents (rlm-ig pattern) so any provider prefix caching applies; whether Inception offers prefix caching was not verified.
- **Diffusion-specific:** whole-block generation makes structured JSON outputs (schemas, `oneOf`) cheap and reliable to request; streaming cadence differs from autoregressive models, so stall detection should be time-based.

### Gaps
- Mercury rate limits, pricing, prefix caching, JSON-schema/structured-output support and measured latency were not verifiable (docs host blocked in this session).

## 8. Concrete design: browser RLM runtime for dLLM Chat (TypeScript, Web Worker)

### Takeaway
A three-part runtime: (1) a **KB Worker** that owns IndexedDB/OPFS indexes (BM25 + embeddings + canonical text) and exposes read-only primitives; (2) an **RLM Orchestrator** (in the same worker or a separate one) running the rlm-ig-style agent loop, ledger and evidence tracker, making model calls through the app's Next.js route with snippets only; (3) a **QuickJS-WASM VM** per agent that runs the model's JS with only the capability functions injected. Answers are `submit()`ted with verified span citations; every byte sent to the server is logged in an egress ledger visible to the user.

### Cited Findings
- Architecture template: host loop ↔ model backend; REPL worker holds `context` and variables; sub-calls/tools are RPCs to the host; `submit → schema check → Result`. — [rlm-ig README diagram](https://github.com/ishaangupta-yb/rlm-ig)
- Handle/stub results and per-document coordinates. — [Matryoshka README](https://github.com/yogthos/Matryoshka)
- QuickJS limits and promise/asyncify APIs. — [quickjs-emscripten README](https://github.com/justjake/quickjs-emscripten)
- Worker CSP is set by the worker script's own response header (blob/data workers inherit). — [MDN (mdn/content)](https://github.com/mdn/content/blob/main/files/en-us/web/api/web_workers_api/using_web_workers/index.md)
- Search library options on npm (for BM25 inside the KB worker): `minisearch` 7.2.0 (MIT), `@orama/orama` 3.1.18 (Apache-2.0, hybrid/vector capable), `wink-bm25-text-search` 3.1.2 (last modified 2022). — [npm registry](https://www.npmjs.com/package/minisearch)

### Inferences
**Loop (per user question)**
1. Orchestrator builds the opening message: task, KB summary (`describe()`-style: doc count, total chars, top titles/types, per-doc sizes — the paper's "constant-size metadata"), primitive catalog with signatures, limits (turns, output chars, sub-call capacity, depth), answer schema `{answer, citations[], status}`.
2. Root model (mercury-3, medium) replies with a short note + one ```` ```js ```` block. Orchestrator extracts code (rlm-ig repair rules), compiles in QuickJS (syntax error → immediate feedback, no VM run), runs with interrupt deadline and memory cap.
3. Primitive calls go VM → host functions → KB Worker (search/read) or Model Gateway (sub-calls). The gateway applies the ledger (reserve-before-call), batching, concurrency, cache (hash of prompt+spans), egress metering, and attaches span ids to outputs.
4. Observation = stdout + last value, clipped middle to ~6–8k chars, + footer `[turn k/N · t s · calls c/C · egress e/E]` + novelty/duplicate warnings.
5. Stop on valid `submit`; else forced final turn on turn cap, budget, no-progress×3 or hard time limit; return `partial` with ledger summary.
6. Post-submit: verify each quote against canonical text (exact match), optional `llm_map` support check, render answer with clickable citations (page/bbox highlight).

**Module layout (TypeScript)**
- `kb-worker.ts` (owns storage; Comlink/postMessage RPC): `list, outline, read, grep, bm25, semantic, hybrid, neighbors, expand`.
- `rlm/orchestrator.ts`: `runQuestion(task, opts) → AsyncIterable<RlmEvent>`; agents tree; depth control; prompts.
- `rlm/vm.ts`: QuickJS runtime factory: `setMemoryLimit`, `setMaxStackSize`, `setInterruptHandler(deadline)`; injects frozen `kb`, `llm`, `llm_map`, `rlm`, `cite`, `submit`, `print`, `vars`; no `Date` (or a fixed clock), seeded `Math.random`; marshals only JSON + opaque handle ids.
- `rlm/ledger.ts`: `{turns, calls, charsIn, charsOut, egressChars, wallMs}` with `reserve()`, grace allowance.
- `rlm/evidence.ts`: spans read, hits seen, citations issued, code hashes, call cache; `progress(turn) → boolean`.
- `rlm/gateway.ts`: `fetch('/api/kb-llm', {model, effort, system, prompt, spans})`, AbortController, retries (3 consecutive failures → abort like Matryoshka), streaming stall timer.
- Server route `/api/kb-llm`: stateless pass-through to Mercury; no logging of bodies; validates request size against a per-call cap; does not accept tools.
- `rlm/trace.ts`: JSONL-like event log kept locally (IndexedDB) for a "show work" panel (rlm-ig tracing pattern).

**Defaults to start with**: root turns 12, sub-agent turns 6, depth 1 (2 on aggregation intent), sub-calls 150, concurrency 6, per-sub-call input ≤16k chars, egress ≤200k chars/question (user-configurable), wall-clock 90 s soft/150 s hard, cell CPU 2 s, VM memory 128 MB, output clip 8k chars. These mirror rlm-ig/Matryoshka/official defaults scaled for an interactive chat.

**Security posture**: VM has no ambient authority; KB worker exposes read-only methods; sandbox worker script served with CSP `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'`; documents are untrusted input (prompt injection) — the KB agent gets no write tools, no integrations/MCP tools, and no network except the metered gateway; sub-LLM outputs are treated as data (rlm-ig security guidance).

### Gaps
- Not validated by a prototype in this session; performance (QuickJS cell speed, KB worker query latency on large corpora, Mercury end-to-end turn latency) needs measurement.
- Whether to run orchestrator and KB in one worker vs two (memory vs message overhead) is undecided without profiling.
