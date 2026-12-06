"""Judge validation study on HotpotQA (docs/kb/BENCH.md: "The judge is validated before it is trusted").

    bench/.venv/bin/python -I scripts/kb-bench/judge/validate_hotpot.py [--n 150] [--seed 7] [--repeat 50]

1. Sample N HotpotQA distractor/validation questions (seed != 2026; excluding every id in
   tests/eval/manifests/hotpotqa*.json) whose gold answer is a short entity (<= 5 normalised tokens,
   not yes/no).
2. Generate a candidate answer with @cf/meta/llama-3.3-70b-instruct-fp8-fast (temperature 0):
   - items 0..2N/3: both gold paragraphs (+ 2 distractors), "easy";
   - the rest: only ONE gold paragraph + 3 distractors, "hard" (so some answers are wrong / declined);
   - style alternates: even index = full sentence(s) with [n] citations (like the agent), odd = short answer.
3. Judge every candidate: RAGAS AnswerAccuracy (both sub-judges recorded), the FRAMES autorater and the
   abstention judge; rule metrics: containment (score.ts answerMatches) and token F1.
4. Agreement (Cohen's kappa, confusion) of each judge variant with containment; disagreement dump for
   the manual audit; self-consistency: the first --repeat items are judged again with fresh calls
   (cache read disabled, stored under a separate salt).

Writes bench/judge-validation/hotpot/{items.jsonl,agreement.json,disagreements.jsonl}.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import sys
from pathlib import Path

os.environ.setdefault("RAGAS_DO_NOT_TRACK", "true")
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "analysis"))

import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402

import judge as J  # noqa: E402
import llm  # noqa: E402
import prompts  # noqa: E402
import rules  # noqa: E402
import stats  # noqa: E402

REPO = HERE.parents[2]
PARQUET = REPO / "bench/raw/hotpotqa/hf/distractor/validation-00000-of-00001.parquet"
OUT = REPO / "bench/judge-validation/hotpot"

GEN_SYSTEM = "You answer questions using only the numbered passages provided. Never use outside knowledge."
GEN_SENTENCE = """Passages:
{passages}

Question: {question}

Answer in one or two complete sentences, and put the passage number in brackets (e.g. [2]) after each sentence it supports. If the passages do not contain the answer, say that the information is not in the passages."""
GEN_SHORT = """Passages:
{passages}

Question: {question}

Reply with only the answer (a few words, no sentence). If the passages do not contain the answer, reply exactly: not in the passages"""


def load_items(n: int, seed: int) -> list[dict]:
    df = pd.read_parquet(PARQUET)
    excluded: set[str] = set()
    for m in (REPO / "tests/eval/manifests").glob("hotpotqa*.json"):
        for it in json.loads(m.read_text()).get("items", []):
            excluded.add(str(it["id"]).removeprefix("hotpot-"))
    rows = []
    for r in df.itertuples():
        if r.id in excluded:
            continue
        g = rules.normalize_answer(r.answer)
        toks = g.split()
        if not toks or len(toks) > 5 or g in ("yes", "no"):
            continue
        rows.append(r)
    rng = np.random.default_rng(seed)
    pick = rng.permutation(len(rows))[:n]
    out = []
    for k, i in enumerate(pick):
        r = rows[i]
        titles = list(r.context["title"])
        paras = {t: "".join(s) for t, s in zip(titles, r.context["sentences"])}
        gold_titles = list(dict.fromkeys(r.supporting_facts["title"]))
        distract = [t for t in titles if t not in gold_titles]
        hard = k >= (2 * n) // 3
        use = ([gold_titles[0]] + distract[:3]) if hard else (gold_titles + distract[:2])
        prng = np.random.default_rng(seed * 1000 + k)
        use = [use[j] for j in prng.permutation(len(use))]
        out.append({
            "id": f"hotpot-{r.id}", "question": r.question, "answers": [r.answer], "type": r.type, "level": r.level,
            "condition": "hard" if hard else "easy", "style": "sentence" if k % 2 == 0 else "short",
            "passages": [f"[{j + 1}] {t}: {paras[t]}" for j, t in enumerate(use)],
            "gold_paragraphs_given": [t for t in use if t in gold_titles],
        })
    return out, len(excluded), len(rows)


async def generate(client, it: dict) -> str:
    llm.PHASE.set("candidate_generation")
    tmpl = GEN_SENTENCE if it["style"] == "sentence" else GEN_SHORT
    out = await llm.chat(client, tmpl.format(passages="\n\n".join(it["passages"]), question=it["question"]),
                         model=llm.CANDIDATE_MODEL, system=GEN_SYSTEM, temperature=0.0, max_tokens=200)
    return (out["content"] or "").strip()


async def judge_one(Jd: J.Judge, it: dict) -> dict:
    q, ans, golds = it["question"], J.strip_citations(it["candidate"]), it["answers"]
    if not ans:
        return {"answer_accuracy": 0.0, "frames_correct": False, "judge_declined": None}
    res = await asyncio.gather(Jd.answer_accuracy(q, ans, golds), Jd.frames(q, ans, golds), Jd.abstention(q, ans), return_exceptions=True)
    out: dict = {}
    for name, r in zip(("accuracy", "frames", "abstention"), res):
        if isinstance(r, BaseException):
            out.setdefault("errors", {})[name] = repr(r)[:300]
        else:
            out.update(r)
    return out


def binarize(it: dict) -> dict:
    aa = it.get("answer_accuracy")
    raw = (it.get("answer_accuracy_raw") or [{}])[0]
    j1 = raw.get("judge1")
    j2 = raw.get("judge2")
    nan = lambda v: v is None or (isinstance(v, float) and math.isnan(v))  # noqa: E731
    v = {
        "aa>=0.5": None if nan(aa) else aa >= 0.5,
        "aa>=0.75": None if nan(aa) else aa >= 0.75,
        "aa==1": None if nan(aa) else aa >= 1.0,
        "aa_judge1>=2": None if nan(j1) else j1 >= 2,
        "aa_judge1==4": None if nan(j1) else j1 >= 4,
        "aa_judge2>=2": None if nan(j2) else j2 >= 2,
        "frames": it.get("frames_correct"),
    }
    # The same variants with the abstention guard (a declined answer is never correct).
    dec = it.get("judge_declined") is True
    for k in list(v):
        if v[k] is not None:
            v[k + "+guard"] = v[k] and not dec
    return v


def agreement(items: list[dict], rule_key: str = "rule_contains", subset=None) -> dict:
    res = {}
    rs = [i for i in items if subset is None or subset(i)]
    for variant in rs[0]["verdicts"]:
        pairs = [(i["verdicts"][variant], i[rule_key]) for i in rs if i["verdicts"].get(variant) is not None]
        if not pairs:
            continue
        j, r = zip(*pairs)
        k = stats.cohen_kappa(list(j), list(r))
        tp = sum(a and b for a, b in pairs)
        tn = sum((not a) and (not b) for a, b in pairs)
        fp = sum(a and not b for a, b in pairs)  # judge correct, rule wrong
        fn = sum((not a) and b for a, b in pairs)  # judge wrong, rule correct
        res[variant] = {
            "n": len(pairs), "kappa": k["kappa"], "kappa_ci": k["ci"], "agreement": (tp + tn) / len(pairs),
            "confusion": {"judge1_rule1": tp, "judge0_rule0": tn, "judge1_rule0": fp, "judge0_rule1": fn},
            "judge_acc": sum(j) / len(j), "rule_acc": sum(r) / len(r),
        }
    return res


async def main_async(args) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    items, n_excl, n_pool = load_items(args.n, args.seed)
    print(f"pool {n_pool} short-entity items after excluding {n_excl} manifest ids; sampled {len(items)}", file=sys.stderr)
    client = llm.make_client(concurrency=args.concurrency)
    cands = await asyncio.gather(*(generate(client, it) for it in items))
    for it, c in zip(items, cands):
        it["candidate"] = c
        clean = J.strip_citations(c)
        it["rule_contains"] = rules.answer_matches(clean, it["answers"])
        it["rule_f1"] = rules.answer_f1(clean, it["answers"])
        it["rule_abstain_regex"] = rules.is_abstention({"answer": clean, "status": "ok"})
    Jd = J.Judge(client, {"accuracy", "frames", "abstention"})
    judged = await asyncio.gather(*(judge_one(Jd, it) for it in items))
    for it, j in zip(items, judged):
        it.update(j)
        it["verdicts"] = binarize(it)

    # Self-consistency: fresh calls (no cache read), stored under a separate salt.
    rep_client = llm.make_client(concurrency=args.concurrency, mode="write", salt=args.repeat_salt)
    Jr = J.Judge(rep_client, {"accuracy", "frames", "abstention"})
    rep = await asyncio.gather(*(judge_one(Jr, it) for it in items[: args.repeat]))
    sc = {"n": len(rep)}
    a1 = [it.get("answer_accuracy") for it in items[: args.repeat]]
    a2 = [r.get("answer_accuracy") for r in rep]
    sc["answer_accuracy_identical"] = sum(1 for x, y in zip(a1, a2) if x == y)
    sc["answer_accuracy_mean_abs_diff"] = float(np.nanmean([abs(x - y) for x, y in zip(a1, a2) if x is not None and y is not None]))
    for name, key in (("frames", "frames_correct"), ("abstention", "judge_declined")):
        x = [it.get(key) for it in items[: args.repeat]]
        y = [r.get(key) for r in rep]
        pairs = [(a, b) for a, b in zip(x, y) if a is not None and b is not None]
        sc[name] = {"n": len(pairs), "flips": sum(a != b for a, b in pairs), "kappa": stats.cohen_kappa([a for a, _ in pairs], [b for _, b in pairs])["kappa"] if pairs else None}
    for it, r in zip(items[: args.repeat], rep):
        it["repeat"] = {k: r.get(k) for k in ("answer_accuracy", "answer_accuracy_raw", "frames_correct", "judge_declined")}
        it["repeat_verdicts"] = binarize({**it, **r})
    for v in items[0]["verdicts"]:
        pairs = [(it["verdicts"][v], it["repeat_verdicts"][v]) for it in items[: args.repeat] if it["verdicts"].get(v) is not None and it["repeat_verdicts"].get(v) is not None]
        sc.setdefault("binary_flips", {})[v] = {"n": len(pairs), "flips": sum(a != b for a, b in pairs)}

    with open(OUT / "items.jsonl", "w") as f:
        for it in items:
            f.write(json.dumps(J._nanfix(it), ensure_ascii=False) + "\n")
    report = {
        "n": len(items), "seed": args.seed, "pool": n_pool, "excluded_manifest_ids": n_excl,
        "candidate_model": llm.CANDIDATE_MODEL, "judge_model": llm.JUDGE_MODEL, "judge_params": llm.JUDGE_PARAMS,
        "rule_accuracy_contains": sum(i["rule_contains"] for i in items) / len(items),
        "agreement_vs_contains": agreement(items),
        "agreement_vs_contains_by_style": {s: agreement(items, subset=lambda i, s=s: i["style"] == s) for s in ("sentence", "short")},
        "agreement_vs_f1>=0.5_short_style": agreement([{**i, "rule_f1b": (i["rule_f1"] or 0) >= 0.5} for i in items], "rule_f1b", subset=lambda i: i["style"] == "short"),
        "abstention_judge_vs_regex": stats.cohen_kappa([bool(i.get("judge_declined")) for i in items], [i["rule_abstain_regex"] for i in items]),
        "mean_f1_by_frames": {str(v): float(np.mean([i["rule_f1"] for i in items if i.get("frames_correct") is v])) for v in (True, False) if any(i.get("frames_correct") is v for i in items)},
        "self_consistency": sc,
        "usage": llm.USAGE.as_dict(),
    }
    (OUT / "agreement.json").write_text(json.dumps(J._nanfix(report), indent=2))
    with open(OUT / "disagreements.jsonl", "w") as f:
        for it in items:
            v = it["verdicts"]
            if v.get("frames") != it["rule_contains"] or v.get("aa>=0.5") != it["rule_contains"]:
                f.write(json.dumps(J._nanfix({k: it.get(k) for k in ("id", "question", "answers", "candidate", "style", "condition", "rule_contains", "rule_f1", "answer_accuracy", "answer_accuracy_raw", "frames_correct", "judge_declined", "frames_raw", "abstention_raw")}), ensure_ascii=False) + "\n")
    for v, a in report["agreement_vs_contains"].items():
        print(f"{v:22s} n={a['n']:3d} kappa={a['kappa']:.3f} [{a['kappa_ci'][0]:.3f},{a['kappa_ci'][1]:.3f}] agree={a['agreement']:.3f} conf={a['confusion']}")
    print(json.dumps(J._nanfix(sc), indent=1))
    print(json.dumps(report["usage"]["total"]))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--n", type=int, default=150)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--repeat", type=int, default=50)
    ap.add_argument("--repeat-salt", default="selfcons-1")
    ap.add_argument("--concurrency", type=int, default=8)
    args = ap.parse_args()
    if args.seed == 2026:
        raise SystemExit("seed 2026 is the benchmark's sampling seed; use another")
    asyncio.run(main_async(args))


if __name__ == "__main__":
    main()
