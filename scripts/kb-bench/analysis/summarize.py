"""Summary of one run, with intervals and strata (docs/kb/BENCH.md § Statistics).

    bench/.venv/bin/python -I scripts/kb-bench/analysis/summarize.py runs/<run> --set tests/eval/sets/<set>.json \\
        [--judged [dir]] [--out file.md]

Rule metrics are recomputed in Python from results.jsonl (rules.py, a port of tests/eval/score.ts)
and cross-checked item by item against the stored `score` and against summary.json; any mismatch is
printed (a run scored by an older score.ts shows up here). Citation exactness is checked against the
set's text for plain-text/markdown docs (their canonical text equals the source) and trusts the
citation tier for other mimes (html, pdf), whose canonical text Python does not rebuild.
Proportions get Wilson 95% intervals, means a percentile bootstrap (10k, seeded). Strata: type, split.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import common  # noqa: E402
import rules  # noqa: E402
import stats  # noqa: E402


def block(rows: list[dict]) -> dict:
    b: dict = {"n": len(rows)}
    for m in common.RULE_BINARY + common.JUDGE_BINARY:
        v = [r[m] for r in rows if isinstance(r.get(m), bool)]
        if v:
            b[m] = stats.summarize_binary(v)
    for m in common.RULE_CONTINUOUS + common.JUDGE_CONTINUOUS:
        v = [r[m] for r in rows if isinstance(r.get(m), (int, float)) and not isinstance(r.get(m), bool) and not math.isnan(r[m])]
        if v:
            b[m] = stats.summarize_continuous(v)
    for m in common.COST:
        v = [r[m] for r in rows if isinstance(r.get(m), (int, float))]
        if v:
            b[m] = {"mean": sum(v) / len(v), "p50": rules.quantile(v, 0.5), "p95": rules.quantile(v, 0.95), "total": sum(v), "n": len(v)}
    return b


def cross_check(run: Path, set_path: str) -> list[str]:
    items = {i["id"]: i for i in json.loads(Path(set_path).read_text())["items"]}
    rows = common.read_jsonl(run / "results.jsonl")
    doc_text = common.doc_text_fn(set_path)
    issues, scores = [], []
    for r in rows:
        if r["id"] not in items:
            issues.append(f"{r['id']}: not in set")
            continue
        s = rules.score_item(items[r["id"]], r, doc_text)
        scores.append(s)
        for k, v in (r.get("score") or {}).items():
            mine = s.get(k)
            same = (mine is None and v is None) or (isinstance(v, float) and isinstance(mine, (int, float)) and abs(mine - v) < 1e-9) or mine == v
            if not same:
                issues.append(f"{r['id']}.{k}: stored {v!r} != recomputed {mine!r}")
    sp = run / "summary.json"
    if sp.exists():
        ref = json.loads(sp.read_text()).get("summary", {})
        mine = rules.summarize(scores, [r for r in rows if r["id"] in items])
        for k, v in ref.items():
            m = mine.get(k)
            if isinstance(v, (int, float)) and isinstance(m, (int, float)):
                ok = abs(v - m) < 1e-9 or (math.isnan(v) and math.isnan(m))
            elif isinstance(v, list) and isinstance(m, list):
                ok = len(v) == len(m) and all(abs(x - y) < 1e-9 for x, y in zip(v, m))
            else:
                ok = v == m or (v is None and isinstance(m, float) and math.isnan(m))  # NaN -> null in JSON
            if not ok:
                issues.append(f"summary.{k}: stored {v!r} != recomputed {m!r}")
    return issues


def to_markdown(name: str, summ: dict) -> str:
    lines = [f"# {name}", ""]

    def table(title: str, b: dict) -> None:
        lines.extend([f"## {title} (n = {b['n']})", "", "| Metric | Value | 95% CI | n |", "|---|---|---|---|"])
        for m in common.RULE_BINARY + common.JUDGE_BINARY:
            if m in b:
                v = b[m]
                lines.append(f"| {m} | {common.fmt(v['mean'], pct=True)} | {common.fmt(v['ci'][0], pct=True)}–{common.fmt(v['ci'][1], pct=True)} (Wilson) | {v['n']} |")
        for m in common.RULE_CONTINUOUS + common.JUDGE_CONTINUOUS:
            if m in b:
                v = b[m]
                lines.append(f"| {m} | {common.fmt(v['mean'])} | {common.fmt(v['ci'][0])}–{common.fmt(v['ci'][1])} (bootstrap) | {v['n']} |")
        for m in common.COST:
            if m in b:
                v = b[m]
                lines.append(f"| {m} | p50 {v['p50']:.4g} / p95 {v['p95']:.4g} / total {v['total']:.4g} | | {v['n']} |")
        lines.append("")

    table("All items", summ["overall"])
    for key in ("by_split", "by_type"):
        for g, b in summ.get(key, {}).items():
            table(f"{key[3:]} = {g}", b)
    return "\n".join(lines)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("run")
    ap.add_argument("--set", required=True)
    ap.add_argument("--judged", nargs="?", const=True, default=False, help="include judged.jsonl (from the run dir, or the given dir)")
    ap.add_argument("--rep", type=int, default=0)
    ap.add_argument("--out", help="markdown path (default: print only)")
    args = ap.parse_args()
    run = Path(args.run)
    issues = cross_check(run, args.set)
    rows = list(common.load_run(run, args.set, args.judged, rep=args.rep).values())
    summ = {"overall": block(rows), "by_split": {}, "by_type": {}}
    for key, field in (("by_split", "split"), ("by_type", "type")):
        g = defaultdict(list)
        for r in rows:
            g[str(r.get(field))].append(r)
        if len(g) > 1:
            summ[key] = {k: block(v) for k, v in sorted(g.items())}
    md = to_markdown(run.name, summ)
    if issues:
        md += "\n## Cross-check against the runner (score.ts)\n\n" + "\n".join(f"- {i}" for i in issues) + "\n"
    else:
        md += "\n## Cross-check against the runner (score.ts)\n\nAll per-item scores and summary.json fields match.\n"
    print(md)
    if args.out:
        Path(args.out).write_text(md)
    sys.exit(0)


if __name__ == "__main__":
    main()
