"""Paired A/B comparison of two runs on the same items (docs/kb/BENCH.md § Statistics).

    bench/.venv/bin/python -I scripts/kb-bench/analysis/compare.py --a runs/<A> --b runs/<B> \\
        [--set tests/eval/sets/<set>.json] [--judged] [--split dev|test] [--rep 0] [--out file.md]

Joins results by item id (items present in both runs only; with repeats, --rep picks one).
Binary metrics: A, B, Δ = B − A with the paired-bootstrap 95% CI, exact McNemar p.
Continuous metrics: means, Δ with the paired-bootstrap 95% CI, paired randomization test p (10k).
Holm–Bonferroni over all quality metrics in the table (cost rows are reported, not corrected).
With --set the rule metrics are recomputed from results.jsonl (rules.py = score.ts); otherwise the
stored `score` is used. --judged adds judge metrics from <run>/judged.jsonl (or --judged-a/-b dirs).
"""
from __future__ import annotations

import argparse
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import common  # noqa: E402
import stats  # noqa: E402


def compare(a: dict[str, dict], b: dict[str, dict], judged: bool, seed: int = stats.DEFAULT_SEED) -> tuple[list[dict], int]:
    ids = sorted(set(a) & set(b))
    rows: list[dict] = []
    quality_bin = list(common.RULE_BINARY) + (list(common.JUDGE_BINARY) if judged else [])
    quality_cont = list(common.RULE_CONTINUOUS) + (list(common.JUDGE_CONTINUOUS) if judged else [])
    for m in quality_bin:
        pairs = [(a[i][m], b[i][m]) for i in ids if isinstance(a[i].get(m), bool) and isinstance(b[i].get(m), bool)]
        if not pairs:
            continue
        x = [p[0] for p in pairs]
        y = [p[1] for p in pairs]
        mc = stats.mcnemar_exact(x, y)
        bd = stats.paired_bootstrap_diff([float(v) for v in x], [float(v) for v in y], seed=seed)
        rows.append({"metric": m, "kind": "binary", "n": len(pairs), "a": sum(x) / len(x), "b": sum(y) / len(y),
                     "diff": bd["diff"], "ci": bd["ci"], "p": mc["p"], "test": f"McNemar exact (b01={mc['b01']}, b10={mc['b10']})", "quality": True})
    for m in quality_cont + list(common.COST):
        pairs = [(a[i][m], b[i][m]) for i in ids if isinstance(a[i].get(m), (int, float)) and isinstance(b[i].get(m), (int, float))
                 and not isinstance(a[i].get(m), bool) and not (math.isnan(a[i][m]) or math.isnan(b[i][m]))]
        if not pairs:
            continue
        x = [float(p[0]) for p in pairs]
        y = [float(p[1]) for p in pairs]
        bd = stats.paired_bootstrap_diff(x, y, seed=seed)
        rt = stats.paired_randomization_test(x, y, seed=seed)
        rows.append({"metric": m, "kind": "continuous", "n": len(pairs), "a": sum(x) / len(x), "b": sum(y) / len(y),
                     "diff": bd["diff"], "ci": bd["ci"], "p": rt["p"], "test": "paired randomization" + (" (exact)" if rt["exact"] else " (10k)"),
                     "quality": m not in common.COST})
    q = [r for r in rows if r["quality"]]
    for r, adj in zip(q, stats.holm([r["p"] for r in q])):
        r["p_holm"] = adj
    return rows, len(ids)


def to_markdown(rows: list[dict], n: int, a_name: str, b_name: str) -> str:
    out = [f"# A/B: `{a_name}` (A) vs `{b_name}` (B)", "", f"{n} paired items. Δ = B − A; 95% CI: paired bootstrap (10k, seeded). "
           "Holm–Bonferroni over the quality rows.", "",
           "| Metric | n | A | B | Δ | 95% CI of Δ | p | p (Holm) | Test |", "|---|---|---|---|---|---|---|---|---|"]
    for r in rows:
        pct = r["kind"] == "binary"
        f = (lambda v: common.fmt(v, pct=True)) if pct else (lambda v: common.fmt(v, digits=3))
        d = (lambda v: f"{100 * v:+.1f} pp") if pct else (lambda v: f"{v:+.3f}")
        out.append(f"| {r['metric']} | {r['n']} | {f(r['a'])} | {f(r['b'])} | {d(r['diff'])} | [{d(r['ci'][0])}, {d(r['ci'][1])}] | "
                   f"{r['p']:.4g} | {common.fmt(r.get('p_holm'), digits=4) if r['quality'] else '—'} | {r['test']} |")
    return "\n".join(out) + "\n"


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--a", required=True)
    ap.add_argument("--b", required=True)
    ap.add_argument("--set")
    ap.add_argument("--judged", action="store_true")
    ap.add_argument("--judged-a")
    ap.add_argument("--judged-b")
    ap.add_argument("--split", choices=("dev", "test"))
    ap.add_argument("--rep", type=int, default=0)
    ap.add_argument("--out", help="markdown path (default: <b>/compare-vs-<a name>.md)")
    args = ap.parse_args()
    ja = args.judged_a or args.judged
    jb = args.judged_b or args.judged
    A = common.load_run(args.a, args.set, ja, rep=args.rep)
    B = common.load_run(args.b, args.set, jb, rep=args.rep)
    if args.split:
        A = {k: v for k, v in A.items() if v.get("split") == args.split}
        B = {k: v for k, v in B.items() if v.get("split") == args.split}
    only = (set(A) ^ set(B))
    if only:
        print(f"warning: {len(only)} items are in only one run and are left out", file=sys.stderr)
    rows, n = compare(A, B, bool(ja or jb))
    md = to_markdown(rows, n, Path(args.a).name, Path(args.b).name)
    print(md)
    out = Path(args.out) if args.out else Path(args.b) / f"compare-vs-{Path(args.a).name}.md"
    out.write_text(md)
    print(f"wrote {out}", file=sys.stderr)


if __name__ == "__main__":
    main()
