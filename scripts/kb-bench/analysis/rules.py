"""Python port of tests/eval/score.ts (rule-based scoring), kept byte-for-byte equivalent in
behaviour so Python analyses reproduce the runner's numbers.

Notes on the port:
- JS `\\b` and `\\w` (no `u` flag) are ASCII-only, so the article and abstention regexes use re.ASCII.
- `[^\\p{L}\\p{N}\\s.%$-]` is implemented with the `regex` module (Unicode properties).
- token_f1 / answerF1 follow score.ts tokenF1 (SQuAD/HotpotQA token F1, yes/no/noanswer exact only),
  max over gold answers after stripping citation tokens ([n], \\[n\\], [cN]).
"""
from __future__ import annotations

import math
import re
import unicodedata
from collections import Counter
from typing import Callable, Iterable, Sequence

import regex

_ARTICLES = re.compile(r"\b(a|an|the)\b", re.ASCII)
_NONWORD = regex.compile(r"[^\p{L}\p{N}\s.%$-]")
_QUOTES = re.compile("[‘’“”]")
_THOUSANDS = re.compile(r"(\d),(\d)")
_PERIOD = re.compile(r"\.(?!\d)")
_WS = re.compile(r"\s+")


def normalize_answer(s: str) -> str:
    s = unicodedata.normalize("NFKC", s).lower()
    s = _QUOTES.sub("'", s)
    s = _THOUSANDS.sub(r"\1\2", s)
    s = _NONWORD.sub(" ", s)
    s = _PERIOD.sub(" ", s)
    s = _ARTICLES.sub(" ", s)
    s = _WS.sub(" ", s)
    return s.strip()


def answer_matches(prediction: str, answers: Sequence[str]) -> bool:
    p = f" {normalize_answer(prediction)} "
    for a in answers:
        g = normalize_answer(a)
        if g and f" {g} " in p:
            return True
    return False


def _tokens(xs: Iterable[str]) -> list[str]:
    return [t for t in normalize_answer(" ".join(xs)).split(" ") if t]


def evidence_f1(cited: Sequence[str], gold: Sequence[str]) -> float:
    p, g = _tokens(cited), _tokens(gold)
    if not p or not g:
        return 0.0
    overlap = sum((Counter(p) & Counter(g)).values())
    if not overlap:
        return 0.0
    precision, recall = overlap / len(p), overlap / len(g)
    return 2 * precision * recall / (precision + recall)


_SPECIAL = {"yes", "no", "noanswer"}
CITATION_TOKEN = re.compile(r"\\?\[(?:c?\d+)\\?\]")


def token_f1(prediction: str, gold: str) -> float:
    p = [t for t in normalize_answer(prediction).split(" ") if t]
    g = [t for t in normalize_answer(gold).split(" ") if t]
    if not p or not g:
        return 1.0 if len(p) == len(g) else 0.0
    if (len(g) == 1 and g[0] in _SPECIAL) or (len(p) == 1 and p[0] in _SPECIAL):
        return 1.0 if p == g else 0.0
    overlap = sum((Counter(p) & Counter(g)).values())
    if not overlap:
        return 0.0
    precision, recall = overlap / len(p), overlap / len(g)
    return 2 * precision * recall / (precision + recall)


def strip_citations(answer: str) -> str:
    return CITATION_TOKEN.sub(" ", answer)


def answer_f1(prediction: str, answers: Sequence[str]) -> float | None:
    if not answers:
        return None
    clean = strip_citations(prediction)
    return max(token_f1(clean, a) for a in answers)


_VERBS = r"(contains?|mentions?|address(es)?|covers?|includes?|states?|specif(y|ies)|describes?|provides?|says?)"
_ABSTAIN = re.compile(
    r"\b(not (found|stated|specified|mentioned|covered|addressed|in the (documents?|sources?|library))|"
    r"no (information|mention|evidence|policy|data|details?) (on|about|regarding|for|of)|"
    r"cannot (find|answer|determine)|can't (find|answer)|couldn't find|could not find|"
    r"unable to (find|answer|determine)|(do|does|did) not (say|mention|contain|include|cover|address|state|specify|describe|provide))\b"
    r"|\b(none|neither) of (them|these|those|the (documents?|sources?|files?|passages?))\b[^.]{0,60}\b" + _VERBS + r"\b"
    r"|\bnone " + _VERBS + r"\b"
    r"|\b(isn't|is not|wasn't|was not|aren't|are not) (mentioned|stated|specified|covered|addressed|described|provided|included|found|available)\b(?! (?:as|in addition|alongside))"
    r"|\bno (relevant |such |specific )?(information|mention|evidence|policy|data|details?|record)\b[^.]{0,40}\b(was|were|is|are|could be) (found|available|given|provided)\b"
    r"|\binsufficient information\b",
    re.I | re.ASCII,
)


def is_abstention(r: dict) -> bool:
    return r.get("status") in ("abstained", "refused") or bool(_ABSTAIN.search(r.get("answer") or ""))


def score_item(item: dict, r: dict, doc_text: Callable[[str], str | None] | None = None) -> dict:
    """Mirror of scoreItem. doc_text(docName) -> canonical text, or None to trust citation tiers."""
    abstained = is_abstention(r)
    unanswerable = bool(item.get("unanswerable"))
    answers = item.get("answers") or []
    correct = abstained if unanswerable else (not abstained and answer_matches(r.get("answer") or "", answers))
    cites = r.get("citations") or []

    def exact_ok(c: dict) -> bool:
        text = doc_text(c.get("docName")) if doc_text else None
        if text is not None:
            return text[c["start"] : c["end"]] == c.get("quote")
        return c.get("tier") in ("exact", "normalized")

    exact = [c for c in cites if exact_ok(c)]
    supporting = [c for c in exact if c.get("verdict") not in ("unsupported", "contradicted")]
    gold = item.get("evidence") or []

    def overlaps_gold(q: str) -> bool:
        nq = normalize_answer(q)
        for g in gold:
            ng = normalize_answer(g)
            if ng in nq or nq in ng or evidence_f1([q], [g]) >= 0.5:
                return True
        return False

    grounded = correct if unanswerable else (correct and any((overlaps_gold(c.get("quote") or "") if gold else True) for c in supporting))
    gold_docs = item.get("goldDocs") or []
    cited_names = {c.get("docName") for c in supporting}
    return {
        "id": item["id"],
        "correct": correct,
        "grounded": grounded,
        "abstained": abstained,
        "unanswerable": unanswerable,
        "citationExact": len(exact),
        "citationTotal": len(cites),
        "evidenceF1": evidence_f1([c.get("quote") or "" for c in cites], gold) if gold and not unanswerable else None,
        "citedDocRecall": (sum(1 for d in gold_docs if d in cited_names) / len(gold_docs)) if gold_docs and not unanswerable else None,
        "answerF1": None if unanswerable or not answers else answer_f1(r.get("answer") or "", answers),
    }


def quantile(xs: Sequence[float], q: float) -> float:
    """Linear interpolation (same as score.ts quantile and numpy's default)."""
    if not xs:
        return math.nan
    s = sorted(xs)
    pos = (len(s) - 1) * q
    lo, hi = math.floor(pos), math.ceil(pos)
    return s[lo] + (s[hi] - s[lo]) * (pos - lo)


def ts_bootstrap_ci(xs: Sequence[float], iterations: int = 1000, seed: int = 7) -> tuple[float, float]:
    """Exact replica of score.ts bootstrapCI (LCG RNG), for cross-checking summary.json."""
    if not xs:
        return (math.nan, math.nan)
    state = seed & 0xFFFFFFFF

    def rand() -> float:
        nonlocal state
        state = (state * 1664525 + 1013904223) & 0xFFFFFFFF
        return state / 2**32

    means = []
    n = len(xs)
    for _ in range(iterations):
        tot = 0.0
        for _ in range(n):
            tot += xs[int(rand() * n)]
        means.append(tot / n)
    return (quantile(means, 0.025), quantile(means, 0.975))


def wilson_ci(k: int, n: int, z: float = 1.959963984540054) -> tuple[float, float]:
    """Mirror of score.ts wilsonCI."""
    if not n:
        return (math.nan, math.nan)
    p = k / n
    den = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / den
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return (max(0.0, centre - half), min(1.0, centre + half))


def summarize(scores: Sequence[dict], results: Sequence[dict]) -> dict:
    """Mirror of score.ts summarize (same keys)."""
    n = len(scores)

    def mean(xs):
        return sum(xs) / len(xs) if xs else math.nan

    grounded = [1 if s["grounded"] else 0 for s in scores]
    cites = sum(s["citationTotal"] for s in scores)
    exact = sum(s["citationExact"] for s in scores)
    abst = [s for s in scores if s["abstained"]]
    unans = [s for s in scores if s["unanswerable"]]
    f1s = [s["evidenceF1"] for s in scores if s["evidenceF1"] is not None]
    a_f1 = [s.get("answerF1") for s in scores if s.get("answerF1") is not None]
    doc_recall = [s.get("citedDocRecall") for s in scores if s.get("citedDocRecall") is not None]
    n_correct = sum(1 for s in scores if s["correct"])
    n_grounded = sum(1 for s in scores if s["grounded"])
    ms = [r["ms"] for r in results]
    stopped: dict[str, int] = {}
    for r in results:
        stopped[r["stoppedBy"]] = stopped.get(r["stoppedBy"], 0) + 1
    return {
        "n": n,
        "accuracy": mean([1 if s["correct"] else 0 for s in scores]),
        "accuracyWilson": list(wilson_ci(n_correct, n)),
        "groundedWilson": list(wilson_ci(n_grounded, n)),
        "meanAnswerF1": mean(a_f1) if a_f1 else None,
        "meanCitedDocRecall": mean(doc_recall) if doc_recall else None,
        "groundedAccuracy": mean(grounded),
        "groundedCI": list(ts_bootstrap_ci(grounded)),
        "citationExactRate": exact / cites if cites else math.nan,
        "abstentionPrecision": (sum(1 for s in abst if s["unanswerable"]) / len(abst)) if abst else math.nan,
        "abstentionRecall": (sum(1 for s in unans if s["abstained"]) / len(unans)) if unans else math.nan,
        "meanEvidenceF1": mean(f1s) if f1s else None,
        "latencyP50": quantile(ms, 0.5),
        "latencyP95": quantile(ms, 0.95),
        "latencyMax": max(ms) if ms else math.nan,
        "callsMedian": quantile([r["serverCalls"] for r in results], 0.5),
        "egressMedian": quantile([r["egressChars"] for r in results], 0.5),
        "egressP95": quantile([r["egressChars"] for r in results], 0.95),
        "costTotal": sum(r["costUsd"] for r in results),
        "stoppedBy": stopped,
    }
