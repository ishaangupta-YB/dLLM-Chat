# B3: LLM judge and statistics

Workstream B3 of the KB benchmark (protocol: `docs/kb/BENCH.md`, not edited). It delivers the
judge (`scripts/kb-bench/judge/`), the statistics and analysis tools (`scripts/kb-bench/analysis/`),
and a validation of the judge on real data. **Bottom line:** the FRAMES autorater prompt on
`@cf/openai/gpt-oss-120b` is fit for purpose as the binary correctness judge. On the 24 items where
it disagreed with rule-based containment, a hand audit found the judge right on 21, the rule right
on 1, and 2 ambiguous. Run twice it gave the same verdict on all 50 items. RAGAS `AnswerAccuracy`
works as a continuous score but should not be used at a strict threshold. Faithfulness and context
recall work, with the caveats listed below.

**Blocker for the coordinator.** The Cloudflare account is on the Workers **free** allocation of
10,000 neurons per day. After the validation study it returns HTTP 429 with code 4006 ("you have
used up your daily free allocation of 10,000 neurons"). Judging the 100-item HotpotQA dev run
needs about 75k neurons (§5), which is about 7 days of the free allocation, or about **$0.80** on
Workers Paid. The whole suite needs roughly 0.75M neurons (about $8) per configuration. **The judge
runs need the Workers Paid plan.** `judge.py` now stops immediately on this error, with a clear
message. Everything already done is cached, so a rerun resumes where it stopped.

## 1. Configuration (pinned)

| Item | Value |
|---|---|
| Judge model | Cloudflare Workers AI `@cf/openai/gpt-oss-120b`, OpenAI-compatible base `https://api.cloudflare.com/client/v4/accounts/$CF_ID/ai/v1`, key `$CF_TOKEN` |
| Judge params | `temperature 0`, `top_p 1`, `max_tokens 4000`, `reasoning_effort "low"` (`scripts/kb-bench/judge/llm.py: JUDGE_PARAMS`) |
| Embeddings | `@cf/baai/bge-m3` via the OpenAI-compatible `/embeddings` endpoint (works, 1024-d); used only by answer relevancy |
| RAGAS | **0.4.4**, modern "collections" API: `ragas.llms.llm_factory("@cf/openai/gpt-oss-120b", provider="openai", client=AsyncOpenAI(...), **JUDGE_PARAMS)`. This uses the instructor adapter with `instructor.Mode.JSON` (`response_format: json_object`, which Workers AI accepts). The model id does not start with `gpt-`/`o<n>`, so RAGAS's reasoning-model remapping (temperature forced to 1, `max_completion_tokens`) is **not** applied, and temperature 0 goes through. Embeddings: `ragas.embeddings.OpenAIEmbeddings(client, model="@cf/baai/bge-m3")`. |
| Metric classes | `ragas.metrics.collections.AnswerAccuracy`, `Faithfulness`, `ContextRecall`, `AnswerRelevancy(strictness=1)`; prompts live in `bench/.venv/lib/python3*/site-packages/ragas/metrics/collections/<metric>/util.py` |
| Own prompts | `scripts/kb-bench/judge/prompts.py`: the FRAMES autorater (verbatim, see §2) and the abstention judge |
| Cache | `bench/cache/judge/<k[:2]>/<k>.json`, k = sha256(salt + endpoint path + canonical JSON request body), where the body holds the model, the full messages and every parameter. Implemented as an httpx transport under the openai SDK, so RAGAS calls and our own calls share it. Only responses with non-null content are stored. |
| Retries / concurrency | In the transport: 429/5xx/network errors are retried up to 8 times with exponential backoff (2^k s, max 60 s, plus jitter) and Retry-After is honoured. A semaphore allows 8 calls in flight. The openai SDK's own retries are off. |
| Installed | `pytest 9.2.0` (`bench/.venv/bin/pip install pytest`). Nothing else. |

Why the RAGAS metrics are called through their internals: the 0.4 `ascore()` returns only a number.
To keep the raw verdicts (statements, per-statement verdict and reason, attributions, the two
AnswerAccuracy ratings), `judge.py` calls the same steps that `ascore()` runs
(`_get_judge_rating`, `_create_statements`/`_create_verdicts`, `ContextRecallPrompt` + `agenerate`)
with the same prompts and the same arithmetic. These are private methods, so this depends on
ragas 0.4.4. Pin the version.

### reasoning_effort and max_tokens

`reasoning_effort` is accepted and changes behaviour. On a toy prompt, completion tokens went from
116 (default) to 47 (low), and `reasoning_content` from 383 to 118 characters. The systematic
comparison (`effort_check.py`: low vs medium vs low with max_tokens 300 on 60 study items) **was not
completed**: the first attempt was killed when the sandbox worker restarted, and the rerun hit the
neuron quota. Run it once the quota allows. "low" is the pinned setting. The validation below was
done at "low", so its κ and stability numbers apply to "low". With max_tokens too small, gpt-oss
spends the budget on reasoning and returns `content: null`. Those responses are never cached;
RAGAS counts them as a failed parse (NaN after its retries).

## 2. Metrics (what `judge.py` computes)

```
bench/.venv/bin/python -I scripts/kb-bench/judge/judge.py --set <set.json> --results runs/<run>/results.jsonl \
    [--out <dir>] [--metrics accuracy,frames,faithfulness,context_recall,answer_relevancy,abstention|all] \
    [--correct-from frames|answer_accuracy] [--aa-threshold 0.5] [--contexts-fallback citations|none] \
    [--keep-plan-hints] [--max-context-chars 100000] [--concurrency 8] [--cache rw|write|off] [--salt S] [--limit N] [--dry-run]
```

`--dry-run` parses the set and results and plans every call, but calls nothing; it prints the
number of calls per metric and an estimate of the context tokens. A Workers AI quota error
(code 4006) stops the run at once, and reruns resume from the cache.

**Real-data check on `bench/runs/base-r1/hotpotqa-dev/results.jsonl`** (100 items, contexts captured):
- The dry run parses every line. It plans 100 abstention, 100 FRAMES, 100 AnswerAccuracy (×2 calls
  × gold answers), 98 faithfulness (×2 calls) and 98 context-recall calls. Two items have no
  `contexts` (`contexts_source: none`), so they get no context metrics. Contexts: median 21k
  characters, max 57k, none truncated. Estimated context input: about 1.05M tokens.
- The live judge run was started and hit the quota on its first calls, so no judged numbers exist
  for this run yet.
- The same code path ran end to end with real `contexts` on the live smoke run (§4a).

All judge inputs are the answer **with citation tokens removed** (`[1]`, `\[2\]`, `[c3]`, `[1, 2]`).

| Field | Items | Definition |
|---|---|---|
| `answer_accuracy` | answerable, not judge-only | RAGAS AnswerAccuracy: two judge prompts rate 0/2/4 (the second with the answer and reference swapped), averaged and divided by 4 (0, .25, .5, .75, 1). **Max over the gold answers.** Raw ratings are in `answer_accuracy_raw`. |
| `frames_correct` | answerable, not judge-only (all sets) | FRAMES autorater, TRUE if TRUE for any gold answer. The full output (explanation + decision) is in `frames_raw`. |
| `judge_declined` | all, not judge-only | Abstention judge (our prompt): does the response decline, i.e. say the information is not in the documents and not commit to an answer? |
| `judge_correct` | | Unanswerable → `judge_declined` (never compared with answers). Answerable → `frames_correct` by default (`--correct-from answer_accuracy` uses `answer_accuracy >= --aa-threshold`). FRAMES sets always use the autorater. Both `judge_correct_frames` and `judge_correct_aa` are always written. An empty answer counts as wrong. |
| `faithfulness` | all with contexts | RAGAS Faithfulness: share of the answer's statements supported by the contexts. Statements, verdicts and reasons are in `faithfulness_raw`. |
| `context_recall` | answerable with contexts | RAGAS ContextRecall against `answers[0]` (the canonical gold). Attributions are in `context_recall_raw`. |
| `answer_relevancy` | `judge-only` items | RAGAS AnswerRelevancy, strictness 1 (the cache would make repeats identical), bge-m3 cosine. |

Items tagged `judge-only` (RAGBench) get only faithfulness and answer relevancy.

**Choice of AnswerAccuracy over FactualCorrectness.** Gold answers are short entities ("27 days",
"KT Music"), while the agent writes sentences. FactualCorrectness splits both texts into claims and
scores precision/recall/F1, so every extra true sentence in the answer lowers precision, and a
one-entity reference does not split into meaningful claims. AnswerAccuracy (NVIDIA's dual judge)
compares the answer with the reference in the context of the question, which fits this case. Its
weakness is documented in §4: the "fully contained" wording gives 2 ("partial") to correct answers
that add detail, and the swapped second judge sometimes gives 4 to a non-answer. That is why the
binary verdict comes from the FRAMES prompt.

**Contexts.** `contexts` from the runner are the exact user/tool messages the root model received.
The opening message holds a `## Plan hints` section with a *model-written guess at the answer*
("A plausible answer looks like: … 25 days …", labelled as a guess). It is removed before
faithfulness and recall (`--keep-plan-hints` keeps it); otherwise a hallucinated answer that matches
the guess would count as "supported". When contexts total more than 100k characters, the head and
tail halves are kept (`contexts_truncated`). Results without `contexts` (older runs) fall back to
the cited quotes (`contexts_source: citations`). That fallback is stricter: a claim that is true but
was not quoted counts as unsupported. The summary is stratified by `contexts_source`.

**FRAMES autorater prompt.** Copied verbatim from Krishna et al. 2024 (arXiv:2409.12941v3), Appendix,
Figure 6 "Auto-rating Prompt", with system message "You are a helpful assistant.". It was fetched
from arxiv.org/html on 2026-12-06 and keeps the original line breaks and characters (’, –). Only
`<<question>>`, `<<LLM_response>>` and `<<ground_truth_answer>>` are substituted. The decision is the
last `Decision: TRUE|FALSE` in the output.

**Outputs.** `<out>/judged.jsonl` has one line per results line (`id`, `rep`, type/split/tags, every
metric, the raw verdicts, `contexts_source`, `rule_correct` from the run, per-item `judge_usage`, and
`errors` if any). `<out>/judge_summary.json` has the config, and for the overall set and per
`type`, `split` and `contexts_source`: binary metrics with Wilson 95% CIs; continuous metrics with
10k seeded percentile-bootstrap CIs; `faithfulness_non_declined`; abstention accuracy on
unanswerables; the false-abstention rate on answerables; judge-vs-rule agreement with the
disagreeing ids; and token usage per metric. `--out` defaults to the run directory, which is where
`compare.py --judged` looks.

## 3. Statistics and analysis tools

`scripts/kb-bench/analysis/`:

- `stats.py` (importable + CLI). `wilson`, `bootstrap_mean_ci` (percentile, 10k, seeded PCG64),
  `paired_bootstrap_diff`, `mcnemar_exact` (two-sided binomial on discordant pairs),
  `paired_randomization_test` (sign flip; exact enumeration for n ≤ 16, otherwise 10k Monte Carlo
  with the (c+1)/(N+1) estimator), `holm`, `cohen_kappa` (Fleiss–Cohen–Everitt asymptotic SE and CI,
  plus the confusion table), `flip_rate` (Wilson CI + McNemar drift check), `summarize_binary/continuous`.
- `rules.py`: port of `tests/eval/score.ts`, updated to the coordinator's latest version: `tokenF1`
  with the yes/no/noanswer rule, `answerF1` after stripping citation tokens, `citedDocRecall` over
  supporting citations, the broader ABSTAIN regex, `wilsonCI`, and the new summary fields. Port
  details: JS `\b` is ASCII-only, so the article and abstention regexes use `re.ASCII`;
  `\p{L}\p{N}` comes from the `regex` module; `ts_bootstrap_ci` copies the TS LCG so `groundedCI`
  matches to the bit.
- `test_stats.py`: 35 tests. 33 pass and 2 skip (`bench/.venv/bin/python -I -m pytest scripts/kb-bench/analysis/test_stats.py -q`).
  Reference values: statsmodels `proportion_confint(wilson)`, `mcnemar(exact=True)`,
  `multipletests(holm)` and `cohens_kappa` (kappa, SE and CI to 1e-9); scipy `bootstrap(percentile)`
  and `permutation_test(samples)` (exact case to 1e-12; Monte Carlo case within MC error); paired
  t-test as a sanity check. Two parity tests against `score.ts`:
  (a) a differential test that runs the real `score.ts` under `node --experimental-strip-types` on
  19 tricky strings (Unicode, articles, thousands separators, the new abstention phrasings) and
  requires identical `normalizeAnswer`, `isAbstention` and `tokenF1`;
  (b) re-scoring every `runs/*smoke*` run, plus `bench/runs/base-r1/hotpotqa-dev`, and comparing
  with the stored `score` and `summary.json` (NaN is compared as JSON null). All fields match on
  `runs/dbg-smoke05` and on hotpotqa-dev (100 items). Test (b) skips runs that are older than the
  current `score.ts`, which is the reason for the 2 skips. **Parity with the updated `score.ts` is
  confirmed** for the four changes in the coordinator's note: `tokenF1`/`answerF1`,
  `citedDocRecall`, the ABSTAIN regex, and the `wilsonCI` summary fields.
  - Citation exactness is checked against the set's own text for text/markdown docs, whose canonical
    text equals the source. This is needed: hotpotqa-dev has 2 `fuzzy`-tier citations that are in
    fact verbatim, and trusting the tier mis-scores them. For html/pdf docs the tier is trusted.
- `summarize.py <run> --set <set> [--judged [dir]] [--out md]`: one run, rule metrics recomputed in
  Python, Wilson/bootstrap CIs, cost p50/p95/total, strata by split and type, and an item-by-item
  cross-check against the stored `score` and `summary.json`. On
  `runs/2026-12-06-bc6ea02-…-smoke-replay` everything matches. On
  `runs/2026-12-06-3c5a711+dirty-smoke-arctic-smoke-live` it flags smoke-11, which that run scored
  with the previous ABSTAIN regex ("…; none contain a policy…" is now an abstention). That is the
  intended behaviour.
- `compare.py --a <runA> --b <runB> [--set] [--judged | --judged-a D --judged-b D] [--split] [--rep] [--out]`:
  joins by id. For each metric it prints A, B, Δ, the paired-bootstrap CI of Δ, the p-value (exact
  McNemar for binary metrics, paired randomization for continuous ones) and the Holm-adjusted p
  (over the quality rows; cost rows are not corrected). Markdown goes to `<b>/compare-vs-<a>.md`.

## 4. Validation

### 4a. Smoke runs

| Run | judge_correct | rule correct | answer_accuracy | faithfulness | context_recall | judge calls / tokens in / out |
|---|---|---|---|---|---|---|
| `runs/2026-12-06-bc6ea02-default-mercury-3-low-smoke-replay` (no contexts → citation fallback) | 12/12 | 12/12 | 0.900 | 0.755 | 1.000 | 96 / 73k / 12k |
| `runs/2026-12-06-3c5a711+dirty-smoke-arctic-smoke-live` (real contexts) | 11/12 | 10/12 (stored; 11/12 under the current score.ts) | 0.875 | 0.889 (0.970 on non-declined) | 1.000 | 97 / 100k / 12.5k |

Outputs: `bench/judge-runs/{smoke-replay-bc6ea02,smoke-live}/` (gitignored).

Observations, read item by item:
- smoke-05 (live): the agent declined ("I couldn't find support…"). FRAMES gives FALSE and the
  abstention judge gives declined, both correct. RAGAS AnswerAccuracy gives **0.5**: judge 1 rates 0,
  but the swapped judge 2 rates the gold "1,008,000 USD" against the non-answer as 4. This is a
  systematic weakness of the swapped judge and the reason AA ≥ 0.5 is not used as the primary
  verdict.
- smoke-01: judge 1 rates 4 against "27" but 2 against "27 days" (the answer "adds" detail).
  Taking the max over gold answers hides some of this.
- smoke-11 (live): faithfulness 0.0. A decline ("none of the documents contain…") is a negative
  claim that no context entails. That is why `faithfulness_non_declined` is reported.
- Replay run, citation fallback: smoke-03 faithfulness 0.0, because the quote "go-live is planned
  for 3 November 2026" does not name Rotterdam. This shows why the fallback is stricter than real
  contexts.
- The judge and rules agree on 11/12 live items. The one difference is smoke-11, where the judge is
  right and the stale stored score is wrong.

### 4b. Agreement study (HotpotQA)

`bench/.venv/bin/python -I scripts/kb-bench/judge/validate_hotpot.py --n 150 --seed 7 --repeat 50`
(about 3 min, 950 calls). Outputs: `bench/judge-validation/hotpot/{items,agreement,disagreements}.json*`.

- **Items.** 150 of 6,360 HotpotQA distractor/validation questions with a short gold entity
  (≤ 5 normalised tokens, not yes/no), drawn with seed 7. All 300 ids in
  `tests/eval/manifests/hotpotqa*.json` were excluded. Data: the local copy of `hotpotqa/hotpot_qa`
  at revision 1908d6a (`bench/raw/hotpotqa`).
- **Candidates.** `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, temperature 0. Items 0–99 ("easy")
  got both gold paragraphs plus 2 distractors. Items 100–149 ("hard") got only one gold paragraph
  plus 3 distractors, so some answers are wrong or declined. Even-numbered items answer in
  sentences with `[n]` citations (agent style); odd-numbered items give a short answer only.
  Containment accuracy: 69%.
- **Judges.** RAGAS AnswerAccuracy (both sub-ratings kept), the FRAMES autorater, and the abstention
  judge. **Rules.** `answer_matches` (containment) and token F1.

Cohen's κ against containment (n = 150; 95% asymptotic CI). Confusion counts are judge/rule:

| Judge variant | κ [95% CI] | agree | J1R1 | J0R0 | J1R0 | J0R1 |
|---|---|---|---|---|---|---|
| **FRAMES autorater** | 0.599 [0.46, 0.74] | 84.0% | 97 | 29 | 17 | 7 |
| AnswerAccuracy ≥ 0.5 | 0.614 [0.47, 0.75] | 84.7% | 98 | 29 | 17 | 6 |
| AnswerAccuracy ≥ 0.75 | 0.582 [0.44, 0.73] | 82.7% | 93 | 31 | 15 | 11 |
| AnswerAccuracy = 1 | 0.607 [0.47, 0.74] | 82.7% | 88 | 36 | 10 | 16 |
| AA judge 1 = 4 only | 0.655 [0.52, 0.79] | 85.3% | 93 | 35 | 11 | 11 |
| FRAMES + abstention guard | 0.577 [0.43, 0.72] | 82.7% | 94 | 30 | 16 | 10 |

By style:
- Sentence answers (n = 75): FRAMES κ 0.573 and AA ≥ 0.5 κ 0.573, but AA = 1 drops to κ 0.418,
  because it rejects 14 answers that containment accepts.
- Short answers (n = 75): against containment, FRAMES κ 0.615 and AA = 1 κ 0.773. Against
  token-F1 ≥ 0.5, FRAMES κ 0.802 and AA ≥ 0.5 κ 0.833.
- Mean token F1 is 0.47 where FRAMES says TRUE and 0.06 where it says FALSE.

κ ≈ 0.6 against containment is "moderate", but the audit shows most of the gap is the **rule's**
error, not the judge's.

**Disagreement audit.** I read all 33 items where FRAMES, AA ≥ 0.5 or AA = 1 disagree with
containment. Labels are in `scripts/kb-bench/judge/validation/hotpot_audit.json`.

| Judge | disagreements with containment | judge right | rule right | ambiguous |
|---|---|---|---|---|
| FRAMES autorater | 24 | **21** | 1 | 2 |
| AnswerAccuracy ≥ 0.5 | 23 | **21** | 0 | 2 |

- **Where the judge is right.** Containment misses paraphrases and partial forms of the entity
  (plural "players"; "Dodge Park" vs "Dodge Memorial Park"; "1994" vs "in 1994"; "Annapolis" vs
  "Annapolis, Maryland"; "U.S. born" vs "American-born"; "England" vs "English"; "Booker Prize" vs
  "Man Booker Prize for Fiction"): 13 items. Containment also fires on an incidental mention inside
  a wrong answer or a decline: 6 items (e.g. it answers "Lake Worth Lagoon" but mentions "the Dundee
  Canal"; it declines while naming "Reese Witherspoon"). In 2 more, the judge reads hedged but
  committed answers correctly.
- **Where the rule is right (FRAMES only).** The judge hallucinated a missing word: the candidate
  "Mensch ärgere dich nicht" was described as "only says 'Mensch ärgere dich'". AnswerAccuracy got
  this item right.
- **Ambiguous.** Two answers say "not in the passages" and then give the right entity anyway (Bob
  Gurr's birth date; Jarome Iginla). Whether that counts as correct is a policy question.
- **AnswerAccuracy = 1 is too strict.** It rejects at least 5 clearly correct sentence answers
  ("KT Music", "1.7 billion", "modernized the outside", "musician") because a terse reference makes
  judge 2 rate the answer as "partial" (2).
- **Abstention guard.** Making a declined answer always wrong lowers κ (0.599 → 0.577). It fixes the
  hedged-but-right cases in one direction and breaks them in the other, so it is not used.

**Abstention judge vs the score.ts ABSTAIN regex** (same 150 candidates). κ = 0.51, with 21
disagreements. I read all 21 and the judge is right in each. In 15, the judge sees declines that the
regex misses (for example the short "not in the passages", a phrase the regex does not list). In 6,
the regex fires on a substantive answer with an aside such as "the stadium is not mentioned". Of the
30 declines found by the judge, 28 are in the "hard" condition, as expected.

### 4c. Self-consistency

The first 50 study items were judged again with fresh calls (cache read disabled, stored under salt
`selfcons-1`):

- FRAMES autorater: **0/50 flips**.
- Abstention judge: **0/50 flips**.
- AnswerAccuracy: identical score on 46/50, mean |Δ| = 0.02. Binary flips: 0 at ≥ 0.5, 3 at ≥ 0.75,
  1 at = 1.

Temperature 0 on Workers AI is close to deterministic but not exactly; the cache makes reruns
exactly reproducible. Limitation: these 50 items are all from the "easy" condition.

### Verdict and thresholds

- **Binary correctness: use the FRAMES autorater on all sets.** The audit shows it is more accurate
  than containment (21:1 on disagreements), and its verdicts are stable. Keep containment as the
  pre-registered rule metric and report both. In this study the judge scored 76% against 69% for containment overall. The gap was mostly on
  short answers (75% vs 60%: partial entity forms), while sentence answers were close (77% vs 79%),
  because containment's incidental-mention false positives and paraphrase misses cancel out.
- **AnswerAccuracy** is reported as a continuous mean. If a binary is needed, use **≥ 0.5** (which
  here equals "judge 1 ≥ 2"). Do not use 0.75 or 1: those thresholds penalise correct answers that
  add detail, and 0.75 is the least stable (3/50 flips).
- **Unanswerables:** use the abstention judge. Report it alongside the regex; the regex misses
  phrasings outside its list.
- **Faithfulness:** report it on non-declined answers, and only from real `contexts`, not the
  citation fallback.
- **Agreement gate for future judge changes:** re-run `validate_hotpot.py`. Require κ against
  containment ≥ 0.55 and zero flips on rerun for the binary judge. An audit is needed whenever κ
  moves by more than 0.05.

## 5. Cost and latency

- **HotpotQA study** (150 items × (AA 2 calls + FRAMES 1 + abstention 1), plus 50 repeats and the
  150 candidate generations): 950 calls, 546k input and 69k output tokens, 179 s wall at
  concurrency 8. Mean live call: 1.4 s. No 429s or errors.
- **Per item, judge only, smoke-live** (small contexts): about 8 calls, 8.3k input and 1.0k output
  tokens. Faithfulness and context recall dominate the input, because the full contexts are sent
  twice.
- **HotpotQA dev, from the dry run:** about 2.1M input tokens (1.05M of them contexts) and about
  0.1M output tokens per 100 items, roughly 21k input tokens per item.
- **Neurons.** Workers AI bills in neurons ($0.011 per 1k on Workers Paid). A least-squares fit over
  the 1,063 cached gpt-oss calls gives exactly **31,818 neurons per M input tokens and 68,182 per M
  output tokens**, i.e. $0.35/M in and $0.75/M out.
  - HotpotQA dev: about 75k neurons, about $0.80 per 100 items.
  - Validation study plus smoke runs: about 31k neurons in total (gpt-oss 27.3k, llama 3.5k), about $0.34.
  - Free allocation: 10k neurons per day (see the blocker at the top).
- `judge_summary.json` now also records neurons per metric (`usage.by_phase.*.neurons`).
- **Cache.** 1.2k entries, about 8 MB at present. Reruns are free and identical.

## 6. Proposed deviations (for the coordinator; BENCH.md not edited)

1. **Answer accuracy.** Use the FRAMES autorater as the binary LLM-judged correctness on **all** sets,
   not only FRAMES. Keep RAGAS AnswerAccuracy as a reported continuous metric (binarised at ≥ 0.5
   when needed). Reason: §4b/§4c and the smoke-05 failure of AA's swapped judge.
2. **Contexts.** Remove the opening message's "## Plan hints" section before the context metrics,
   because it contains a model-written guess at the answer.
3. **Faithfulness.** Report it also on non-declined answers; declines are negative claims.
4. **Unanswerables.** The abstention judge, not only the regex. The broader score.ts regex still
   misses common phrasings ("not in the passages").
5. **Context recall.** Use the first gold answer (`answers[0]`) only, not the max over alternates:
   alternates are the same fact in other surface forms.

## 7. Limitations

- The agreement study uses llama-generated answers on HotpotQA, not the agent's own answers, and a
  single annotator (this workstream) did the audit, without blinding to the judge's verdict.
- The private-method dependency on ragas 0.4.4 (see §1).
- The FRAMES prompt's "ground truth is present" framing is lenient toward answers that hedge.
  A response that lists several candidates including the gold one could pass; the abstention field
  is there to flag these cases.
- Long contexts are truncated head + tail at 100k characters, so evidence in the middle of a long
  trajectory can be missed (counted in `contexts_truncated`).
- Answer relevancy runs with strictness 1. Embeddings come from bge-m3, not RAGAS's default OpenAI
  model, so absolute values are not comparable with published RAGAS numbers.

## Files

- `scripts/kb-bench/judge/llm.py`: client, cache, retries, usage
- `scripts/kb-bench/judge/prompts.py`: FRAMES autorater (verbatim), abstention prompt
- `scripts/kb-bench/judge/judge.py`: the judge CLI
- `scripts/kb-bench/judge/validate_hotpot.py`: agreement and self-consistency study
- `scripts/kb-bench/judge/effort_check.py`: reasoning-effort / max_tokens check (not yet run to completion; quota)
- `scripts/kb-bench/judge/validation/hotpot_audit.json`: hand-audit labels
- `scripts/kb-bench/analysis/{stats,rules,common,summarize,compare}.py`, `test_stats.py`
