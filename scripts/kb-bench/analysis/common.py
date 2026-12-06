"""Shared loading helpers for summarize.py / compare.py."""
from __future__ import annotations

import json
from pathlib import Path

import rules

RULE_BINARY = ("correct", "grounded", "abstained")
RULE_CONTINUOUS = ("answerF1", "evidenceF1", "citedDocRecall")
COST = ("ms", "serverCalls", "turns", "inputTokens", "outputTokens", "egressChars", "costUsd")
JUDGE_BINARY = ("judge_correct", "judge_correct_frames", "judge_correct_aa", "judge_declined")
JUDGE_CONTINUOUS = ("answer_accuracy", "faithfulness", "context_recall", "answer_relevancy")


def read_jsonl(p: Path) -> list[dict]:
    return [json.loads(l) for l in Path(p).read_text().splitlines() if l.strip()]


TEXT_MIMES = ("text/markdown", "text/plain", "text/x-markdown", "text/md")


def doc_text_fn(set_path: str | None):
    """docName -> text to check citation offsets against, for plain-text/markdown docs whose
    canonical text equals the source text (as the runner's ingestion keeps it). Other mimes (html,
    pdf) return None, so the citation tier is trusted, like score.ts without docText."""
    if not set_path:
        return None
    sp = Path(set_path)
    data = json.loads(sp.read_text())
    texts: dict[str, str] = {}
    for d in data.get("docs", []):
        if (d.get("mime") or "").split(";")[0].strip() not in TEXT_MIMES:
            continue
        if d.get("text") is not None:
            texts[d["name"]] = d["text"]
        elif d.get("path"):
            p = sp.parent / d["path"]
            if p.exists():
                texts[d["name"]] = p.read_text()
    return lambda name: texts.get(name)


def load_run(run_dir: str | Path, set_path: str | None = None, judged: bool | str = False, rep: int | None = 0) -> dict[str, dict]:
    """id -> flat row: stored EvalResult fields, rule scores (recomputed from the set when given,
    else the stored `score`), judge fields (when judged=True and judged.jsonl exists).
    judged may be a directory holding judged.jsonl (default: the run directory).
    With repeats, rep selects one repetition (default the first)."""
    run_dir = Path(run_dir)
    rows = read_jsonl(run_dir / "results.jsonl")
    items = {}
    if set_path:
        items = {i["id"]: i for i in json.loads(Path(set_path).read_text())["items"]}
    doc_text = doc_text_fn(set_path)
    seen: dict[str, int] = {}
    out: dict[str, dict] = {}
    for r in rows:
        k = seen.get(r["id"], 0)
        seen[r["id"]] = k + 1
        r_rep = r.get("repeat") if isinstance(r.get("repeat"), int) else k
        if rep is not None and r_rep != rep:
            continue
        score = rules.score_item(items[r["id"]], r, doc_text) if r["id"] in items else (r.get("score") or {})
        flat = {**{c: r.get(c) for c in COST}, **{m: score.get(m) for m in RULE_BINARY + RULE_CONTINUOUS},
                "id": r["id"], "type": r.get("type") or items.get(r["id"], {}).get("type"),
                "split": r.get("split") or items.get(r["id"], {}).get("split"), "stored_score": r.get("score")}
        out[r["id"]] = flat
    jdir = Path(judged) if isinstance(judged, str) else run_dir
    if judged and (jdir / "judged.jsonl").exists():
        for j in read_jsonl(jdir / "judged.jsonl"):
            if rep is not None and j.get("rep", 0) != rep:
                continue
            if j["id"] in out:
                for m in JUDGE_BINARY + JUDGE_CONTINUOUS:
                    out[j["id"]][m] = j.get(m)
    return out


def fmt(x, pct=False, digits=3) -> str:
    if x is None or (isinstance(x, float) and x != x):
        return "n/a"
    if pct:
        return f"{100 * x:.1f}%"
    if isinstance(x, float):
        return f"{x:.{digits}f}"
    return str(x)
