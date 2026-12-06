"""LLM judge for KB benchmark runs (docs/kb/BENCH.md § End to end, LLM judged).

    bench/.venv/bin/python -I scripts/kb-bench/judge/judge.py --set tests/eval/sets/smoke.json \\
        --results runs/<run>/results.jsonl [--out runs/<run>] [--metrics accuracy,faithfulness,...]

Per results line (one agent answer; repeats are judged separately, keyed by id + rep):
  answer_accuracy   RAGAS 0.4 AnswerAccuracy (NVIDIA dual judge, 0/0.25/.../1), max over gold answers
  frames            FRAMES autorater (paper prompt, TRUE/FALSE), TRUE if any gold answer → all sets
                    (the protocol names it for FRAMES; the validation study showed it is the better
                    binary judge everywhere, so it is computed on every answerable item)
  faithfulness      RAGAS Faithfulness: share of the answer's statements supported by `contexts`
  context_recall    RAGAS ContextRecall: share of the gold answer's statements attributable to `contexts`
  answer_relevancy  RAGAS AnswerRelevancy (strictness 1, bge-m3 embeddings) → `judge-only` items only
  abstention        our prompt: does the answer decline (info not in the documents)?
                    unanswerable items: correct = declines (never compared to answers); other items:
                    diagnostic (false abstention).
`judge_correct` (binary): unanswerable → abstention judge; otherwise --correct-from (default
"frames": the FRAMES autorater; "answer_accuracy": answer_accuracy >= --aa-threshold, default 0.5).
Both binaries are always written (judge_correct_frames, judge_correct_aa). Thresholds come from the
validation study (reports/kb-bench/B3-judge.md).

Answers are judged with citation tokens ([1], \\[2\\], [c3]) stripped. Contexts are the run's
`contexts` (what the root model was sent) with the "## Plan hints" section removed (it contains a
model-written guess at the answer, not document text); without `contexts`, the cited quotes are used
(`--contexts-fallback citations`, recorded per item as contexts_source).

Writes <out>/judged.jsonl and <out>/judge_summary.json. Every call is cached on disk (llm.py).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import re
import sys
import time
from collections import defaultdict
from pathlib import Path

os.environ.setdefault("RAGAS_DO_NOT_TRACK", "true")
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "analysis"))

import llm  # noqa: E402
import prompts  # noqa: E402
import rules  # noqa: E402
import stats  # noqa: E402

ALL_METRICS = ("accuracy", "frames", "faithfulness", "context_recall", "answer_relevancy", "abstention")
DEFAULT_AA_THRESHOLD = 0.5
CITE = re.compile(r"\\?\[(?:c?\d+(?:\s*[,;–-]\s*c?\d+)*)\\?\]")
PLAN_HINTS = re.compile(r"(?ms)^## Plan hints\b.*?(?=^## |\Z)")


def strip_citations(s: str) -> str:
    return re.sub(r"[ \t]+([.,;:])", r"\1", re.sub(r"[ \t]{2,}", " ", CITE.sub(" ", s or ""))).strip()


def build_contexts(r: dict, fallback: str, keep_hints: bool, max_chars: int) -> tuple[list[str], str, bool]:
    ctx = r.get("contexts")
    if ctx:
        src = "contexts"
        ctx = [c if keep_hints else PLAN_HINTS.sub("", c) for c in ctx if isinstance(c, str)]
    elif fallback == "citations" and r.get("citations"):
        src = "citations"
        ctx = [c.get("quote") or "" for c in r["citations"] if c.get("quote")]
    else:
        return [], "none", False
    total = sum(len(c) for c in ctx)
    truncated = False
    if total > max_chars:
        # Keep the head and tail of the concatenation (the opening task and the final observations).
        joined = "\n".join(ctx)
        half = max_chars // 2
        ctx = [joined[:half], "[... context truncated for the judge ...]", joined[-half:]]
        truncated = True
    return ctx, src, truncated


class Judge:
    def __init__(self, client, metrics: set[str]):
        from ragas.metrics.collections import AnswerAccuracy, AnswerRelevancy, ContextRecall, Faithfulness

        self.client = client
        self.metrics = metrics
        L = llm.ragas_llm(client)
        self.aa = AnswerAccuracy(llm=L)
        self.faith = Faithfulness(llm=L)
        self.recall = ContextRecall(llm=L)
        self.relevancy = AnswerRelevancy(llm=L, embeddings=llm.ragas_embeddings(client), strictness=1) if "answer_relevancy" in metrics else None

    # Each method returns a dict of fields for judged.jsonl; errors become NaN + an *_error field.

    async def answer_accuracy(self, q: str, ans: str, golds: list[str]) -> dict:
        llm.PHASE.set("answer_accuracy")
        per = []
        for g in golds:
            j1 = await self.aa._get_judge_rating(self.aa.judge1_prompt, q, ans, g)
            j2 = await self.aa._get_judge_rating(self.aa.judge2_prompt, q, g, ans)  # swapped, as in RAGAS
            per.append({"gold": g, "judge1": j1, "judge2": j2, "score": float(self.aa._average_scores(j1 / 4.0, j2 / 4.0))})
        vals = [p["score"] for p in per if not math.isnan(p["score"])]
        return {"answer_accuracy": max(vals) if vals else math.nan, "answer_accuracy_raw": per}

    async def frames(self, q: str, ans: str, golds: list[str]) -> dict:
        llm.PHASE.set("frames")
        per = []
        for g in golds:
            out = await llm.chat(self.client, prompts.frames_prompt(q, ans, g), system=prompts.FRAMES_SYSTEM)
            per.append({"gold": g, "decision": prompts.parse_frames(out["content"]), "output": out["content"]})
        ds = [p["decision"] for p in per if p["decision"] is not None]
        return {"frames_correct": (any(ds) if ds else None), "frames_raw": per}

    async def abstention(self, q: str, ans: str) -> dict:
        llm.PHASE.set("abstention")
        out = await llm.chat(self.client, prompts.abstention_prompt(q, ans))
        obj = prompts.parse_json_obj(out["content"]) or {}
        d = obj.get("declines")
        return {"judge_declined": d if isinstance(d, bool) else None, "abstention_raw": obj or {"unparsed": out["content"]}}

    async def faithfulness(self, q: str, ans: str, ctx: list[str]) -> dict:
        llm.PHASE.set("faithfulness")
        statements = await self.faith._create_statements(q, ans)
        if not statements:
            return {"faithfulness": math.nan, "faithfulness_raw": {"statements": []}}
        verdicts = await self.faith._create_verdicts(statements, "\n".join(ctx))
        v = [s.model_dump() for s in verdicts.statements]
        score = (sum(1 for s in v if s["verdict"]) / len(v)) if v else math.nan
        return {"faithfulness": score, "faithfulness_raw": {"statements": v}}

    async def context_recall(self, q: str, ctx: list[str], reference: str) -> dict:
        from ragas.metrics.collections.context_recall.util import ContextRecallInput, ContextRecallOutput

        llm.PHASE.set("context_recall")
        prompt = self.recall.prompt.to_string(ContextRecallInput(question=q, context="\n".join(ctx), answer=reference))
        res = await self.recall.llm.agenerate(prompt, ContextRecallOutput)
        cl = [c.model_dump() for c in res.classifications]
        score = (sum(c["attributed"] for c in cl) / len(cl)) if cl else math.nan
        return {"context_recall": score, "context_recall_raw": cl}

    async def answer_relevancy(self, q: str, ans: str) -> dict:
        llm.PHASE.set("answer_relevancy")
        r = await self.relevancy.ascore(user_input=q, response=ans)
        return {"answer_relevancy": float(r.value)}


async def judge_row(J: Judge, item: dict, r: dict, rep: int, args, is_frames: bool) -> dict:
    usage: dict = {}
    llm.ITEM.set(usage)
    q = r.get("question") or item["question"]
    raw_answer = r.get("answer") or ""
    ans = strip_citations(raw_answer)
    golds = [g for g in (item.get("answers") or []) if g and g.strip()]
    tags = item.get("tags") or []
    judge_only = "judge-only" in tags
    unanswerable = bool(item.get("unanswerable"))
    ctx, ctx_src, truncated = build_contexts(r, args.contexts_fallback, args.keep_plan_hints, args.max_context_chars)
    out: dict = {
        "id": r["id"], "rep": rep, "judge_model": llm.JUDGE_MODEL, "type": item.get("type") or r.get("type"), "split": item.get("split") or r.get("split"),
        "tags": tags, "unanswerable": unanswerable, "judge_only": judge_only,
        "contexts_source": ctx_src, "contexts_chars": sum(len(c) for c in ctx), "contexts_truncated": truncated,
        "rule_correct": (r.get("score") or {}).get("correct"),
        "errors": {},
    }
    plan: list[tuple[str, object]] = []
    m = J.metrics
    if not ans:
        out["empty_answer"] = True
    if judge_only:
        if "faithfulness" in m and ans and ctx:
            plan.append(("faithfulness", J.faithfulness(q, ans, ctx)))
        if "answer_relevancy" in m and ans:
            plan.append(("answer_relevancy", J.answer_relevancy(q, ans)))
    else:
        if "abstention" in m and ans:
            plan.append(("abstention", J.abstention(q, ans)))
        if "faithfulness" in m and ans and ctx:
            plan.append(("faithfulness", J.faithfulness(q, ans, ctx)))
        if not unanswerable and golds:
            if "accuracy" in m and ans:
                plan.append(("accuracy", J.answer_accuracy(q, ans, golds)))
            if "frames" in m and ans:
                plan.append(("frames", J.frames(q, ans, golds)))
            if "context_recall" in m and ctx:
                plan.append(("context_recall", J.context_recall(q, ctx, golds[0])))
    if args.dry_run:
        for _, c in plan:
            c.close()
        ctx_tok = out["contexts_chars"] / 4
        n_ctx_calls = sum(1 for n, _ in plan if n in ("faithfulness", "context_recall"))
        out["dry_run"] = {"plan": [n for n, _ in plan], "est_context_tokens": int(ctx_tok * n_ctx_calls)}
        return out
    results = await asyncio.gather(*(c for _, c in plan), return_exceptions=True)
    for (name, _), res in zip(plan, results):
        if isinstance(res, llm.QuotaExhausted) or (isinstance(res, BaseException) and isinstance(res.__cause__ or res.__context__, llm.QuotaExhausted)):
            raise llm.QuotaExhausted(str(res))
        if isinstance(res, BaseException):
            out["errors"][name] = f"{type(res).__name__}: {str(res)[:300]}"
        else:
            out.update(res)
    # Binary judge correctness.
    if judge_only:
        out["judge_correct"], out["judge_correct_source"] = None, None
    elif unanswerable:
        d = out.get("judge_declined")
        out["judge_correct"] = d if ans else False
        out["judge_correct_source"] = "abstention"
    else:
        if not ans and golds:
            out["answer_accuracy"], out["frames_correct"] = 0.0, False
        aa = out.get("answer_accuracy")
        out["judge_correct_aa"] = None if aa is None or math.isnan(aa) else aa >= args.aa_threshold
        out["judge_correct_frames"] = out.get("frames_correct")
        src = "frames" if (args.correct_from == "frames" or is_frames) else "answer_accuracy"
        out["judge_correct"] = out["judge_correct_frames"] if src == "frames" else out["judge_correct_aa"]
        out["judge_correct_source"] = src if out["judge_correct"] is not None else None
    if "judge_declined" in out and not unanswerable and out.get("judge_declined"):
        out["false_abstention"] = True
    out["judge_usage"] = usage
    if not out["errors"]:
        del out["errors"]
    return out


def _nanfix(o):
    if isinstance(o, float) and math.isnan(o):
        return None
    if isinstance(o, dict):
        return {k: _nanfix(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_nanfix(v) for v in o]
    return o


BINARY = ("judge_correct", "judge_correct_frames", "judge_correct_aa", "rule_correct")
CONTINUOUS = ("answer_accuracy", "faithfulness", "context_recall", "answer_relevancy")


def summarize_rows(rows: list[dict]) -> dict:
    def block(rs: list[dict]) -> dict:
        b: dict = {"n": len(rs)}
        for k in BINARY:
            vals = [r[k] for r in rs if isinstance(r.get(k), bool)]
            if vals:
                b[k] = stats.summarize_binary(vals)
        for k in CONTINUOUS:
            vals = [r[k] for r in rs if isinstance(r.get(k), (int, float)) and r.get(k) is not None and not math.isnan(r[k])]
            if vals:
                b[k] = stats.summarize_continuous(vals)
        fa = [r["faithfulness"] for r in rs if not r.get("judge_declined") and isinstance(r.get("faithfulness"), (int, float))]
        if fa:
            # Declines ("the documents do not say X") are rarely entailed by any context, so
            # faithfulness is also reported on answers the judge did not classify as declines.
            b["faithfulness_non_declined"] = stats.summarize_continuous(fa)
        un = [r for r in rs if r.get("unanswerable")]
        if un:
            b["abstention_correct_unanswerable"] = stats.summarize_binary([bool(r.get("judge_declined")) for r in un])
        ans = [r for r in rs if not r.get("unanswerable") and not r.get("judge_only") and isinstance(r.get("judge_declined"), bool)]
        if ans:
            b["false_abstention_answerable"] = stats.summarize_binary([r["judge_declined"] for r in ans])
        both = [r for r in rs if isinstance(r.get("judge_correct"), bool) and isinstance(r.get("rule_correct"), bool)]
        if both:
            b["judge_vs_rule"] = {
                "agree": sum(r["judge_correct"] == r["rule_correct"] for r in both),
                "n": len(both),
                "judge_only_correct": [r["id"] for r in both if r["judge_correct"] and not r["rule_correct"]],
                "rule_only_correct": [r["id"] for r in both if r["rule_correct"] and not r["judge_correct"]],
            }
        b["errors"] = sum(1 for r in rs if r.get("errors"))
        return b

    out = {"overall": block(rows), "by_type": {}, "by_split": {}, "by_contexts_source": {}}
    for key, field in (("by_type", "type"), ("by_split", "split"), ("by_contexts_source", "contexts_source")):
        groups = defaultdict(list)
        for r in rows:
            groups[str(r.get(field))].append(r)
        if len(groups) > 1 or key == "by_split":
            out[key] = {g: block(rs) for g, rs in sorted(groups.items())}
    return out


async def main_async(args) -> None:
    llm.set_judge(args.judge)
    set_ = json.loads(Path(args.set).read_text())
    items = {i["id"]: i for i in set_["items"]}
    is_frames = set_["name"].startswith("frames")
    metrics = set(ALL_METRICS if args.metrics == "all" else args.metrics.split(","))
    unknown = metrics - set(ALL_METRICS)
    if unknown:
        raise SystemExit(f"unknown metrics: {unknown}")
    rows = [json.loads(l) for l in Path(args.results).read_text().splitlines() if l.strip()]
    if args.limit:
        rows = rows[: args.limit]
    seen: dict[str, int] = defaultdict(int)
    work = []
    for r in rows:
        if r["id"] not in items:
            print(f"warning: {r['id']} not in set; skipped", file=sys.stderr)
            continue
        rep = r.get("repeat") if isinstance(r.get("repeat"), int) else seen[r["id"]]
        seen[r["id"]] += 1
        work.append((items[r["id"]], r, rep))
    client = llm.make_client(concurrency=args.concurrency, mode=args.cache, salt=args.salt)
    J = Judge(client, metrics)
    if args.dry_run:
        rows_ = [await judge_row(J, it, r, rep, args, is_frames) for it, r, rep in work]
        from collections import Counter
        plans = Counter(n for r in rows_ for n in r["dry_run"]["plan"])
        ctx = sum(r["dry_run"]["est_context_tokens"] for r in rows_)
        print(json.dumps({"items": len(rows_), "calls_by_metric": plans, "contexts_source": Counter(r["contexts_source"] for r in rows_),
                          "truncated": sum(r["contexts_truncated"] for r in rows_),
                          "est_context_input_tokens": ctx,
                          "note": "add ~1.5k prompt tokens per call for instructions; see B3-judge.md for neurons per token"}, indent=1))
        return
    t0 = time.time()
    sem = asyncio.Semaphore(max(1, args.concurrency * 2))  # bound items in flight; calls are bounded in the transport
    done = 0

    async def one(item, r, rep):
        nonlocal done
        async with sem:
            res = await judge_row(J, item, r, rep, args, is_frames)
        done += 1
        if done % 10 == 0 or done == len(work):
            print(f"  judged {done}/{len(work)}  ({time.time() - t0:.0f}s)", file=sys.stderr)
        return res

    try:
        judged = await asyncio.gather(*(one(*w) for w in work))
    except llm.QuotaExhausted as exc:
        t = llm.USAGE.total()
        raise SystemExit(f"stopped: Workers AI quota exhausted ({str(exc)[:200]}). Calls made so far are cached; "
                         f"rerun the same command when the quota resets. Usage so far: {t.get('calls', 0):.0f} calls, {t.get('neurons', 0):.0f} neurons.")
    wall = time.time() - t0
    out = Path(args.out or Path(args.results).parent)
    out.mkdir(parents=True, exist_ok=True)
    with open(out / "judged.jsonl", "w") as f:
        for j in judged:
            f.write(json.dumps(_nanfix(j), ensure_ascii=False) + "\n")
    summary = {
        "set": set_["name"], "results": str(args.results), "n": len(judged),
        "config": {
            "judge": llm.JUDGE_NAME, "judge_model": llm.JUDGE_MODEL, "judge_params": llm.JUDGE_PARAMS, "embedding_model": llm.EMBED_MODEL,
            "ragas_version": __import__("ragas").__version__, "metrics": sorted(metrics), "aa_threshold": args.aa_threshold, "correct_from": args.correct_from,
            "frames_autorater": is_frames, "contexts_fallback": args.contexts_fallback, "keep_plan_hints": args.keep_plan_hints,
            "max_context_chars": args.max_context_chars, "cache": args.cache, "salt": args.salt,
        },
        "summary": summarize_rows(judged),
        "usage": llm.USAGE.as_dict(),
        "wall_seconds": wall,
    }
    (out / "judge_summary.json").write_text(json.dumps(_nanfix(summary), indent=2, ensure_ascii=False))
    o = summary["summary"]["overall"]
    def fmt(k):
        v = o.get(k)
        return f"{v['mean']:.3f} [{v['ci'][0]:.3f}, {v['ci'][1]:.3f}] n={v['n']}" if v else "n/a"
    for k in ("judge_correct", "judge_correct_frames", "judge_correct_aa", "rule_correct", "answer_accuracy", "faithfulness", "context_recall", "answer_relevancy", "abstention_correct_unanswerable", "false_abstention_answerable"):
        print(f"{k:34s} {fmt(k)}")
    t = summary["usage"]["total"]
    print(f"judge calls {t.get('calls', 0):.0f} (cached {t.get('cached', 0):.0f}), tokens in {t.get('prompt_tokens', 0):.0f} / out {t.get('completion_tokens', 0):.0f}, wall {wall:.0f}s")
    print(f"wrote {out / 'judged.jsonl'} and {out / 'judge_summary.json'}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--set", required=True)
    ap.add_argument("--judge", choices=sorted(llm.JUDGES), default="cloudflare", help="judge model: cloudflare = gpt-oss-120b (validated default), mercury = mercury-3")
    ap.add_argument("--results", required=True)
    ap.add_argument("--out")
    ap.add_argument("--metrics", default="all", help=f"comma list of {','.join(ALL_METRICS)} or 'all'")
    ap.add_argument("--aa-threshold", type=float, default=DEFAULT_AA_THRESHOLD)
    ap.add_argument("--correct-from", choices=("frames", "answer_accuracy"), default="frames", help="binary correctness for answerable items (FRAMES sets always use frames)")
    ap.add_argument("--contexts-fallback", choices=("citations", "none"), default="citations")
    ap.add_argument("--keep-plan-hints", action="store_true")
    ap.add_argument("--max-context-chars", type=int, default=100_000)
    ap.add_argument("--concurrency", type=int, default=8)
    ap.add_argument("--cache", choices=("rw", "write", "off"), default="rw")
    ap.add_argument("--salt", default="", help="cache-key salt (fresh, separately cached re-runs)")
    ap.add_argument("--limit", type=int)
    ap.add_argument("--dry-run", action="store_true", help="parse everything and plan the calls, but call nothing (prints a token estimate)")
    args = ap.parse_args()
    asyncio.run(main_async(args))


if __name__ == "__main__":
    main()
