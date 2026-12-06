"""Unit tests for stats.py and rules.py against scipy/statsmodels reference values.

    bench/.venv/bin/python -I -m pytest scripts/kb-bench/analysis/test_stats.py -q
"""
from __future__ import annotations

import json
import math
import os
import sys

import numpy as np
import pytest
from scipy import stats as sps
from statsmodels.stats.contingency_tables import mcnemar as sm_mcnemar
from statsmodels.stats.inter_rater import cohens_kappa as sm_kappa
from statsmodels.stats.multitest import multipletests
from statsmodels.stats.proportion import proportion_confint

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import common  # noqa: E402
import rules  # noqa: E402
import stats  # noqa: E402

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))


@pytest.mark.parametrize("k,n", [(0, 10), (1, 10), (5, 10), (10, 10), (37, 50), (143, 200), (1, 1), (0, 1)])
def test_wilson_matches_statsmodels(k, n):
    lo, hi = stats.wilson(k, n)
    rlo, rhi = proportion_confint(k, n, alpha=0.05, method="wilson")
    assert lo == pytest.approx(rlo, abs=1e-12)
    assert hi == pytest.approx(rhi, abs=1e-12)


def test_wilson_empty():
    assert all(math.isnan(v) for v in stats.wilson(0, 0))


def test_bootstrap_mean_ci_matches_scipy_percentile():
    rng = np.random.default_rng(1)
    x = rng.beta(2, 5, size=120)
    lo, hi = stats.bootstrap_mean_ci(x, seed=3)
    ref = sps.bootstrap((x,), np.mean, n_resamples=10_000, method="percentile", random_state=np.random.default_rng(4), vectorized=True)
    # Different RNG streams: agree to Monte Carlo error (~0.003 here).
    assert lo == pytest.approx(ref.confidence_interval.low, abs=0.004)
    assert hi == pytest.approx(ref.confidence_interval.high, abs=0.004)
    # And to the normal approximation for this smooth case.
    se = x.std(ddof=1) / math.sqrt(x.size)
    assert lo == pytest.approx(x.mean() - 1.96 * se, abs=0.005)
    assert hi == pytest.approx(x.mean() + 1.96 * se, abs=0.005)


def test_bootstrap_is_seeded_and_drops_nan():
    x = [0.1, 0.5, np.nan, 0.9, 0.3]
    assert stats.bootstrap_mean_ci(x, seed=9) == stats.bootstrap_mean_ci(x, seed=9)
    assert stats.bootstrap_mean_ci([np.nan])[0] != stats.bootstrap_mean_ci([np.nan])[0]  # NaN
    assert stats.bootstrap_mean_ci([1, 1, 1]) == (1.0, 1.0)


@pytest.mark.parametrize("b01,b10,same", [(0, 0, 10), (3, 0, 5), (2, 9, 30), (12, 13, 1), (1, 20, 0), (40, 25, 100)])
def test_mcnemar_matches_statsmodels(b01, b10, same):
    a = [False] * b01 + [True] * b10 + [True] * same + [False] * same
    b = [True] * b01 + [False] * b10 + [True] * same + [False] * same
    r = stats.mcnemar_exact(a, b)
    assert (r["b01"], r["b10"]) == (b01, b10)
    table = [[same, b10], [b01, same]]  # rows: a right/wrong? statsmodels only uses the off-diagonal
    ref = sm_mcnemar(np.array(table), exact=True).pvalue
    assert r["p"] == pytest.approx(min(1.0, ref), abs=1e-12)


def test_paired_bootstrap_diff():
    rng = np.random.default_rng(5)
    a = rng.integers(0, 2, 300).astype(float)
    b = np.where(rng.random(300) < 0.15, 1 - a, a)
    r = stats.paired_bootstrap_diff(a, b, seed=11)
    d = b - a
    assert r["diff"] == pytest.approx(d.mean())
    se = d.std(ddof=1) / math.sqrt(d.size)
    assert r["ci"][0] == pytest.approx(d.mean() - 1.96 * se, abs=0.006)
    assert r["ci"][1] == pytest.approx(d.mean() + 1.96 * se, abs=0.006)
    ref = sps.bootstrap((d,), np.mean, n_resamples=10_000, method="percentile", random_state=np.random.default_rng(12), vectorized=True)
    assert r["ci"][0] == pytest.approx(ref.confidence_interval.low, abs=0.006)
    assert r["ci"][1] == pytest.approx(ref.confidence_interval.high, abs=0.006)


def _scipy_paired_perm(d, n_resamples):
    return sps.permutation_test(
        (d,), lambda x, axis: np.mean(x, axis=axis), permutation_type="samples", alternative="two-sided",
        n_resamples=n_resamples, random_state=np.random.default_rng(0), vectorized=True,
    ).pvalue


def test_randomization_exact_matches_scipy():
    a = np.array([0.31, 0.52, 0.47, 0.60, 0.22, 0.45, 0.50, 0.38, 0.41, 0.55, 0.29, 0.62])
    b = np.array([0.35, 0.50, 0.58, 0.66, 0.30, 0.44, 0.61, 0.40, 0.49, 0.57, 0.36, 0.60])
    r = stats.paired_randomization_test(a, b)
    assert r["exact"]
    # scipy: one-sample sign-flip over the differences; exact when 2^n <= n_resamples.
    ref = _scipy_paired_perm(b - a, n_resamples=2**12)
    assert r["p"] == pytest.approx(ref, abs=1e-12)


def test_randomization_monte_carlo_matches_scipy():
    rng = np.random.default_rng(2)
    a = rng.random(80)
    b = a + rng.normal(0.03, 0.15, 80)
    r = stats.paired_randomization_test(a, b, seed=1)
    assert not r["exact"]
    ref = _scipy_paired_perm(b - a, n_resamples=10_000)
    assert r["p"] == pytest.approx(ref, abs=0.015)
    # and to the paired t-test for this near-normal case
    assert r["p"] == pytest.approx(sps.ttest_rel(b, a).pvalue, abs=0.03)


def test_randomization_identical_is_one():
    assert stats.paired_randomization_test([1, 2, 3], [1, 2, 3])["p"] == 1.0


def test_holm_matches_statsmodels():
    p = [0.01, 0.04, 0.03, 0.005, 0.2, 0.04]
    ref = multipletests(p, method="holm")[1]
    assert stats.holm(p) == pytest.approx(list(ref), abs=1e-12)
    assert stats.holm([0.5]) == [0.5]
    out = stats.holm([0.01, float("nan"), 0.02])
    assert out[0] == pytest.approx(0.02) and math.isnan(out[1]) and out[2] == pytest.approx(0.02)


@pytest.mark.parametrize(
    "table",
    [
        [[40, 5], [10, 45]],
        [[88, 14], [10, 38]],
        [[20, 5, 1], [3, 30, 4], [2, 6, 29]],
        [[5, 0], [0, 5]],
    ],
)
def test_kappa_matches_statsmodels(table):
    t = np.array(table)
    r1, r2 = [], []
    for i in range(t.shape[0]):
        for j in range(t.shape[1]):
            r1 += [i] * int(t[i, j])
            r2 += [j] * int(t[i, j])
    r = stats.cohen_kappa(r1, r2)
    ref = sm_kappa(t)
    assert r["kappa"] == pytest.approx(ref.kappa, abs=1e-12)
    assert r["se"] == pytest.approx(ref.std_kappa, abs=1e-9)
    assert r["ci"][0] == pytest.approx(ref.kappa_low, abs=1e-9)
    assert r["ci"][1] == pytest.approx(ref.kappa_upp, abs=1e-9)


def test_flip_rate():
    a = [True, True, False, False, True, False, True, True, True, False]
    b = [True, False, False, True, True, False, True, True, False, False]
    r = stats.flip_rate(a, b)
    assert r["flips"] == 3 and r["rate"] == pytest.approx(0.3)
    assert r["ci"] == pytest.approx(proportion_confint(3, 10, method="wilson"))
    assert r["mcnemar"]["discordant"] == 3


# --- rules.py vs score.ts -----------------------------------------------------------------

def test_normalize_matches_score_ts_semantics():
    assert rules.normalize_answer("The 1,450 kg payload.") == "1450 kg payload"
    assert rules.normalize_answer("$1,008,000 USD") == "$1008000 usd"
    assert rules.normalize_answer("It is 3.5% of an Apple") == "it is 3.5% of apple"
    assert rules.normalize_answer("Théâtre d'Orsay") == "théâtre d orsay"
    assert rules.normalize_answer("ISO 3691-4.") == "iso 3691-4"
    assert rules.answer_matches("Full-time employees receive 27 days of leave", ["27 days"])
    assert not rules.answer_matches("It is 270 days", ["27"])


def test_answer_f1():
    assert rules.answer_f1("Paris", ["Paris"]) == 1.0
    assert rules.answer_f1("The capital is Paris [1]", ["Paris", "Lyon"]) == pytest.approx(2 * (1 / 3) * 1 / (1 / 3 + 1))
    assert rules.answer_f1("x", []) is None
    assert rules.token_f1("yes", "yes") == 1.0 and rules.token_f1("yes it is", "yes") == 0.0
    assert rules.strip_citations("a [1] b \\[2\\] c [c3]") == "a   b   c  "


NODE_SNIPPET = """
import { normalizeAnswer, isAbstention, tokenF1 } from '%s';
const xs = JSON.parse(process.argv[2]);
console.log(JSON.stringify({
  norm: xs.map(normalizeAnswer),
  abst: xs.map((a) => isAbstention({ answer: a, status: 'ok' })),
  f1: xs.map((a) => tokenF1(a, 'the 27 days yes')),
}));
"""

FUZZ = [
    "The 1,450 kg payload.", "Théâtre d'Orsay — “quoted” ½ ﬁ", "naïve thé a the", "3.5%, 1,2,3,4 a.b.",
    "ÉCOLE the_a an-the", "x\u00a0y\u2003z", "İstanbul ǅ", "The documents do not mention it",
    "None of the documents in the library mention a remote-work policy.", "This is not mentioned as such",
    "It is not mentioned.", "No relevant information about Atlas-5 was found.", "There is insufficient information.",
    "Neither of them contains it", "none says so", "27 days", "yes", "Cannot determinex", "isn't available here",
]


def test_rules_match_score_ts_via_node(tmp_path):
    import shutil
    import subprocess

    node = shutil.which("node")
    if not node:
        pytest.skip("node not available")
    f = tmp_path / "x.mts"
    f.write_text(NODE_SNIPPET % os.path.join(REPO, "tests", "eval", "score.ts"))
    out = subprocess.run([node, "--experimental-strip-types", "--no-warnings", str(f), json.dumps(FUZZ)], capture_output=True, text=True, timeout=60)
    if out.returncode != 0:
        pytest.skip(f"node cannot run score.ts: {out.stderr[:200]}")
    ref = json.loads(out.stdout.strip().splitlines()[-1])
    assert [rules.normalize_answer(x) for x in FUZZ] == ref["norm"]
    assert [rules.is_abstention({"answer": x, "status": "ok"}) for x in FUZZ] == ref["abst"]
    assert [rules.token_f1(x, "the 27 days yes") for x in FUZZ] == pytest.approx(ref["f1"])


SMOKE = os.path.join(REPO, "tests", "eval", "sets", "smoke.json")
RUN_DIRS = [(os.path.join(REPO, "runs", d), SMOKE) for d in sorted(os.listdir(os.path.join(REPO, "runs"))) if "smoke" in d] if os.path.isdir(os.path.join(REPO, "runs")) else []
RUN_DIRS.append((os.path.join(REPO, "bench", "runs", "base-r1", "hotpotqa-dev"), os.path.join(REPO, "bench", "sets", "hotpotqa.json")))


@pytest.mark.parametrize("run,setp", RUN_DIRS, ids=lambda v: os.path.basename(v))
def test_rules_reproduce_run(run, setp):
    if not os.path.exists(setp):
        pytest.skip("set not built")
    if not os.path.exists(os.path.join(run, "results.jsonl")):
        pytest.skip("no results")
    if os.path.getmtime(os.path.join(run, "results.jsonl")) < os.path.getmtime(os.path.join(REPO, "tests", "eval", "score.ts")):
        pytest.skip("run was scored by an older tests/eval/score.ts")
    items = {i["id"]: i for i in json.load(open(setp))["items"]}
    rows = [json.loads(l) for l in open(os.path.join(run, "results.jsonl")) if l.strip()]
    scores = []
    doc_text = common.doc_text_fn(setp)
    for r in rows:
        s = rules.score_item(items[r["id"]], r, doc_text)
        for k, v in r["score"].items():
            if isinstance(v, float):
                assert s[k] == pytest.approx(v, abs=1e-12), (r["id"], k)
            else:
                assert s[k] == v, (r["id"], k)
        scores.append(s)
    summ = rules.summarize(scores, rows)
    ref = json.load(open(os.path.join(run, "summary.json")))["summary"]
    for k, v in ref.items():
        if isinstance(v, list):
            assert summ[k] == pytest.approx(v, abs=1e-9), k
        elif isinstance(v, float):
            assert summ[k] == pytest.approx(v, abs=1e-9), k
        elif v is None and isinstance(summ[k], float) and math.isnan(summ[k]):
            pass  # JSON.stringify writes NaN as null
        else:
            assert summ[k] == v, k
