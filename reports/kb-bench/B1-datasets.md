# B1: benchmark datasets

Seed 2026 everywhere. Builders: `scripts/kb-bench/datasets/` (see README there). Manifests (exact ids): `tests/eval/manifests/<set>.json`.
Built sets: `bench/sets/<set>.json` (+ `<set>-mini.json`, 8 dev items, round-robin over types; per-item-collection sets keep only the docs those items need, pooled sets keep the whole corpus). Raw data: `bench/raw/<dataset>/`.
All sets were validated against `tests/eval/types.ts` by the builders (unique `(collection, name)`, `.md`/`text/markdown` or `.pdf`/`application/pdf`, goldDocs exist, ids prefixed with the set).
No extra Python packages were installed. `pdftotext` (system) is used only to report FinanceBench evidence matching.

Commands (repo root):
```
PY=bench/.venv/bin/python
$PY -I scripts/kb-bench/datasets/download.py
$PY -I scripts/kb-bench/datasets/build_hotpotqa.py        # hotpotqa + hotpotqa-oracle
$PY -I scripts/kb-bench/datasets/build_multihop_rag.py
$PY -I scripts/kb-bench/datasets/build_frames.py          # live Wikipedia, cached in bench/raw/frames/wiki
$PY -I scripts/kb-bench/datasets/build_financebench.py
$PY -I scripts/kb-bench/datasets/build_ragbench.py
```
Sampling: strata sorted, items id-sorted, `random.Random(2026)` shuffle per stratum, largest-remainder allocation of the total and of the dev quota across strata; the first picks of each stratum are dev. Rebuilds read ids from the manifest.

## hotpotqa / hotpotqa-oracle
- Source: `hotpotqa/hotpot_qa` config `distractor`, split `validation`, revision `1908d6afbbead072334abe2965f91bd2709910ab`. Licence CC BY-SA 4.0.
- Items: 300 = 100 dev / 200 test. bridge 80/160, comparison 20/40. Every validation row has `level=hard`, so the (type, level) strata reduce to type (all strata "hard"); the tag is kept.
- Pooled corpus: 2961 docs (one per title), 1,678,815 chars; chars/doc p50 503, p95 1148, max 3567. Title conflicts (same title, different text): 0.
- Oracle: 600 docs (2 gold paragraphs x 300 collections `hotpot-<id>`), 266,196 chars, p50 405, p95 855, max 1596.
- Evidence: 724 supporting sentences, 724/724 (100%) verbatim in the pooled and the oracle docs.
- Notes: yes/no answers: 21/300 (7%), all comparison questions (tag `yesno`). Paragraph text keeps Wikipedia markup residue as shipped by HotpotQA (e.g. `<ref ...>`), docs named `<title>.md` (unsafe characters replaced by `_`).

## multihop-rag
- Source: `yixuantt/MultiHopRAG`, `corpus.json` + `MultiHopRAG.json`, revision `71ac0d0bd1f951d2d6b70311f7d2ae404e1ffa82`. Licence: ODC-By on the HF card (the paper repo states MIT); articles belong to their publishers.
- Queries have no ids: item id = `multihop-<0-based index in MultiHopRAG.json>`.
- Items: 300 = 100 dev / 200 test. comparison 33/68, inference 32/64, temporal 23/45, null 12/23 (`unanswerable: true`, `answers: []`, original "Insufficient information." in `meta.original_answer`).
- Corpus: 609 docs, 6,399,795 chars; p50 8007, p95 23,106, max 71,162. All titles unique.
- Evidence: 721/721 (100%) `fact` strings verbatim in the article body (docs are title+header+body unchanged). Mean 2.63 gold docs per answerable item.
- Heads-up: 156 of the 265 answerable items (59%) have a yes/no answer, so a chance-level agent scores high on containment accuracy; judge with the null/abstention and grounding metrics too.

## frames
- Source: `google/frames-benchmark` test (824 rows), revision `58d9fb6330f3ab1316d1eca12e5e8ef23dcc22ef`, plus English Wikipedia via the MediaWiki API. Licence Apache-2.0; Wikipedia text CC BY-SA 4.0.
- Strata: primary reasoning type = first type listed in `reasoning_types`. Five strata (population 824): Multiple constraints 327, Numerical reasoning 293, Tabular reasoning 140, Temporal reasoning 50, Post processing 14. Item id = `frames-<row index>`; `meta.reasoning_types` holds the raw string.
- Items: 150 = 50 dev / 100 test. Multiple constraints 20/40, Numerical 18/35, Tabular 8/17, Temporal 3/6, Post processing 1/2 (the last two strata are tiny: report them only pooled).
- Corpus: 471 articles (pageid-deduped, redirects resolved), 11,166,293 chars; p50 12,087, p95 78,633, max 106,669. Mean 3.15 gold docs per item. Section headings converted from `== X ==` to `##`/`###` by level.
- Link parsing: handles `en.m.` hosts, missing scheme, `index.php?title=`/`search=` links, percent-encoding, `#fragments`. One dataset cell (item 231) held nine comma-joined URLs; they are split.
- Failures: 0 unresolved after the split (one transient parse error caused by that cell was fixed). All 150 items have all their links resolved.
- Deviation (documented): Wikipedia text was fetched live on 2026-12-06, not the dataset's snapshot; page revision timestamps range 2023-01-12 to 2026-12-06. Per-article url, resolved title, revid, timestamp are in the manifest (`articles`). The MediaWiki API returned HTTP 429 intermittently; the fetcher backs off, so the first build took ~30 min. Section-level text of the live pages may differ from what annotators saw; some gold answers can be stale. Raw API responses are cached in `bench/raw/frames/wiki/` (rebuilds use the cache).
- No gold evidence passages (`evidence` omitted); goldDocs only.

## financebench
- Source: `PatronusAI/financebench` `financebench_merged.jsonl` (150 open-source questions, 84 distinct documents), revision `e04404e3a97f69f79c14d42f24981a1c9c3bcd18`; PDFs from `raw.githubusercontent.com/patronus-ai/financebench/main/pdfs/<doc_name>.pdf`. Licence CC BY-NC 4.0 (non-commercial); filings are public SEC documents.
- All 84 PDFs downloaded (none > 60 MB, none missing), so all 150 questions were candidates; only the 49 needed PDFs are kept in `bench/raw/financebench/pdfs/` (101.7 MB total, largest 9.5 MB).
- Items: 60 = 20 dev / 40 test. domain-relevant 7/13, metrics-generated 7/13, novel-generated 6/14. Id = `financebench-<5 digits>`.
- Docs: 49 PDF docs, `collection = doc_name`, `path` relative to the set (`../raw/financebench/pdfs/X.pdf`). `evidence` = `evidence_text` values, unfiltered. After `pdftotext -layout` and whitespace removal only 21/77 (27%) are contained in the extracted text (the originals were extracted with another tool), so expect low evidence-F1 against PDF-ingested text; document recall and answer correctness are the reliable signals.
- `question_reasoning` is empty for 20 of 60 items (then no tag). Meta carries question_type, question_reasoning, justification, evidence pages, company, doc_type, doc_period.
- Answers are free-form strings ("$1577.00", sentences); the judge is needed.

## ragbench-techqa / ragbench-covidqa (optional)
- Source: `galileo-ai/ragbench` test split, revision `97808f3e5fd16ede40bbff6c2949af8139b2eb7b`. Licence CC BY-4.0 (subset texts keep their source licences).
- Items: 100 each = 30 dev / 70 test, stratified by annotator `adherence_score` (adherent / not-adherent): techqa 17+41 / 13+29, covidqa 25+59 / 5+11.
- techqa: 500 docs, 1,874,972 chars (p50 3239, p95 8104, max 31,945). covidqa: 400 docs, 230,687 chars (p50 673, p95 818, max 900). Docs `doc-<i>.md` in collection `ragbench-<sub>-<id>`.
- `answers: []` with tag `judge-only` and NOT `unanswerable` (the contract's usual `unanswerable` meaning does not apply; consumers must not treat empty answers as abstention targets). `meta.reference_response` is the original LLM response, not gold. `meta.annotation` holds the TRACe/other scores. The techqa test split has duplicated ids; repeats get a `#n` suffix in the item id (collections are named after it).

## Things downstream users must know
- frames text is live Wikipedia, not a frozen snapshot (see above).
- Evidence verbatim share: hotpotqa 100%, hotpotqa-oracle 100%, multihop-rag 100%, financebench 27% (PDF extraction, not filtered), frames/ragbench n/a (no gold passages). No evidence was dropped.
- `*-mini` files: 8 dev items; hotpotqa-oracle, financebench and ragbench minis hold only the needed docs (16 / 8 / 32-40), the pooled minis keep the full corpus.
- Total size of `bench/sets/*.json` is dominated by the frames corpus (11 MB) and multihop-rag (6.4 MB).
