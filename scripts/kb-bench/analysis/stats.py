"""Statistics for the KB benchmark (docs/kb/BENCH.md § Statistics). Importable and a small CLI.

    bench/.venv/bin/python -I scripts/kb-bench/analysis/stats.py wilson 37 50
    bench/.venv/bin/python -I scripts/kb-bench/analysis/stats.py holm 0.01 0.04 0.03

All resampling is seeded (numpy PCG64) so reports are reproducible.
"""
from __future__ import annotations

import argparse
import itertools
import json
import math
from typing import Sequence

import numpy as np
from scipy import stats as sps

DEFAULT_SEED = 20261206
N_BOOT = 10_000


def _arr(x) -> np.ndarray:
    a = np.asarray(x, dtype=float)
    if a.ndim != 1:
        raise ValueError("expected a 1-D sequence")
    return a


# --- Proportions --------------------------------------------------------------------------

def wilson(k: int, n: int, alpha: float = 0.05) -> tuple[float, float]:
    """Wilson score interval for k successes in n trials (no continuity correction)."""
    if n <= 0:
        return (math.nan, math.nan)
    z = sps.norm.ppf(1 - alpha / 2)
    p = k / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return (max(0.0, centre - half), min(1.0, centre + half))


# --- Bootstrap ----------------------------------------------------------------------------

def bootstrap_mean_ci(x: Sequence[float], n_boot: int = N_BOOT, alpha: float = 0.05, seed: int = DEFAULT_SEED) -> tuple[float, float]:
    """Percentile bootstrap CI of the mean (NaNs dropped)."""
    a = _arr(x)
    a = a[~np.isnan(a)]
    if a.size == 0:
        return (math.nan, math.nan)
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, a.size, size=(n_boot, a.size))
    means = a[idx].mean(axis=1)
    return (float(np.quantile(means, alpha / 2)), float(np.quantile(means, 1 - alpha / 2)))


def paired_bootstrap_diff(a: Sequence[float], b: Sequence[float], n_boot: int = N_BOOT, alpha: float = 0.05, seed: int = DEFAULT_SEED) -> dict:
    """Paired bootstrap of mean(b - a): resample items, keep pairs. Pairs with a NaN are dropped."""
    x, y = _arr(a), _arr(b)
    if x.shape != y.shape:
        raise ValueError("paired samples must have the same length")
    keep = ~(np.isnan(x) | np.isnan(y))
    d = y[keep] - x[keep]
    if d.size == 0:
        return {"diff": math.nan, "ci": (math.nan, math.nan), "n": 0}
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, d.size, size=(n_boot, d.size))
    means = d[idx].mean(axis=1)
    return {
        "diff": float(d.mean()),
        "ci": (float(np.quantile(means, alpha / 2)), float(np.quantile(means, 1 - alpha / 2))),
        "n": int(d.size),
    }


# --- Paired tests -------------------------------------------------------------------------

def mcnemar_exact(a: Sequence[bool], b: Sequence[bool]) -> dict:
    """Exact McNemar: two-sided binomial test on the discordant pairs (b01 = a wrong & b right)."""
    x = np.asarray(a, dtype=bool)
    y = np.asarray(b, dtype=bool)
    if x.shape != y.shape:
        raise ValueError("paired samples must have the same length")
    b01 = int(np.sum(~x & y))
    b10 = int(np.sum(x & ~y))
    n = b01 + b10
    p = 1.0 if n == 0 else float(sps.binomtest(min(b01, b10), n, 0.5, alternative="two-sided").pvalue)
    return {"b01": b01, "b10": b10, "discordant": n, "p": min(1.0, p)}


def paired_randomization_test(a: Sequence[float], b: Sequence[float], n_perm: int = N_BOOT, seed: int = DEFAULT_SEED, exact_max_n: int = 16) -> dict:
    """Two-sided paired randomization (sign-flip) test of mean(b - a) = 0.

    Exact enumeration of all 2^n sign patterns when n <= exact_max_n; otherwise Monte Carlo with
    n_perm draws and the (count + 1) / (n_perm + 1) estimator (never returns 0).
    """
    x, y = _arr(a), _arr(b)
    keep = ~(np.isnan(x) | np.isnan(y))
    d = y[keep] - x[keep]
    n = d.size
    if n == 0:
        return {"diff": math.nan, "p": 1.0, "n": 0, "exact": True}
    obs = abs(d.mean())
    tol = 1e-12 * max(1.0, obs)
    if n <= exact_max_n:
        signs = np.array(list(itertools.product((1.0, -1.0), repeat=n)))
        stats_ = np.abs((signs * d).mean(axis=1))
        p = float(np.mean(stats_ >= obs - tol))
        return {"diff": float(d.mean()), "p": p, "n": int(n), "exact": True}
    rng = np.random.default_rng(seed)
    count = 0
    chunk = 2000
    done = 0
    while done < n_perm:
        m = min(chunk, n_perm - done)
        signs = rng.choice((-1.0, 1.0), size=(m, n))
        count += int(np.sum(np.abs((signs * d).mean(axis=1)) >= obs - tol))
        done += m
    return {"diff": float(d.mean()), "p": (count + 1) / (n_perm + 1), "n": int(n), "exact": False}


def holm(pvalues: Sequence[float]) -> list[float]:
    """Holm–Bonferroni step-down adjusted p-values (same order as the input; NaN passes through)."""
    p = np.asarray(pvalues, dtype=float)
    out = np.full(p.shape, np.nan)
    ok = np.where(~np.isnan(p))[0]
    m = ok.size
    order = ok[np.argsort(p[ok], kind="stable")]
    running = 0.0
    for rank, i in enumerate(order):
        running = max(running, min(1.0, (m - rank) * p[i]))
        out[i] = running
    return out.tolist()


# --- Agreement ----------------------------------------------------------------------------

def cohen_kappa(r1: Sequence, r2: Sequence, alpha: float = 0.05) -> dict:
    """Cohen's kappa with the asymptotic CI (Fleiss, Cohen & Everitt 1969 large-sample variance,
    as in statsmodels.stats.inter_rater.cohens_kappa) and the confusion table."""
    x, y = list(r1), list(r2)
    if len(x) != len(y):
        raise ValueError("ratings must have the same length")
    cats = sorted(set(x) | set(y), key=lambda v: (str(type(v)), v))
    k = len(cats)
    pos = {c: i for i, c in enumerate(cats)}
    t = np.zeros((k, k))
    for a, b in zip(x, y):
        t[pos[a], pos[b]] += 1
    n = t.sum()
    if n == 0:
        return {"kappa": math.nan, "ci": (math.nan, math.nan), "se": math.nan, "n": 0, "table": t.tolist(), "categories": cats}
    p = t / n
    pr, pc = p.sum(axis=1), p.sum(axis=0)
    po = float(np.trace(p))
    pe = float(pr @ pc)
    if pe >= 1.0:
        kappa = 1.0 if po >= 1.0 else math.nan
        return {"kappa": kappa, "ci": (math.nan, math.nan), "se": math.nan, "n": int(n), "po": po, "pe": pe, "table": t.tolist(), "categories": cats}
    kappa = (po - pe) / (1 - pe)
    # Fleiss, Cohen & Everitt (1969) variance of kappa (non-null).
    term1 = sum(p[i, i] * (1 - (pr[i] + pc[i]) * (1 - kappa)) ** 2 for i in range(k))
    term2 = (1 - kappa) ** 2 * sum(p[i, j] * (pc[i] + pr[j]) ** 2 for i in range(k) for j in range(k) if i != j)
    term3 = (kappa - pe * (1 - kappa)) ** 2
    var = (term1 + term2 - term3) / (n * (1 - pe) ** 2)
    se = math.sqrt(max(var, 0.0))
    z = sps.norm.ppf(1 - alpha / 2)
    return {"kappa": float(kappa), "ci": (float(kappa - z * se), float(kappa + z * se)), "se": se, "n": int(n), "po": po, "pe": pe, "table": t.tolist(), "categories": cats}


def flip_rate(run1: Sequence[bool], run2: Sequence[bool], alpha: float = 0.05) -> dict:
    """Share of items whose binary outcome differs between two runs of the same configuration
    (Wilson CI). Also returns McNemar on the flips (a drift check)."""
    x = np.asarray(run1, dtype=bool)
    y = np.asarray(run2, dtype=bool)
    if x.shape != y.shape:
        raise ValueError("runs must have the same length")
    n = int(x.size)
    flips = int(np.sum(x != y))
    lo, hi = wilson(flips, n, alpha)
    return {"n": n, "flips": flips, "rate": flips / n if n else math.nan, "ci": (lo, hi), "mcnemar": mcnemar_exact(x, y)}


def summarize_binary(x: Sequence[bool]) -> dict:
    a = [bool(v) for v in x if v is not None]
    k, n = sum(a), len(a)
    return {"mean": k / n if n else math.nan, "ci": wilson(k, n), "n": n, "k": k, "ci_method": "wilson"}


def summarize_continuous(x: Sequence[float], seed: int = DEFAULT_SEED) -> dict:
    a = np.array([v for v in x if v is not None], dtype=float)
    a = a[~np.isnan(a)]
    return {"mean": float(a.mean()) if a.size else math.nan, "ci": bootstrap_mean_ci(a, seed=seed), "n": int(a.size), "ci_method": "percentile-bootstrap-10k"}


def _cli() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    w = sub.add_parser("wilson")
    w.add_argument("k", type=int)
    w.add_argument("n", type=int)
    h = sub.add_parser("holm")
    h.add_argument("p", type=float, nargs="+")
    m = sub.add_parser("mcnemar", help="two files/strings of 0/1 per item, comma separated")
    m.add_argument("a")
    m.add_argument("b")
    args = ap.parse_args()
    if args.cmd == "wilson":
        print(json.dumps({"p": args.k / args.n, "ci": wilson(args.k, args.n)}))
    elif args.cmd == "holm":
        print(json.dumps(holm(args.p)))
    elif args.cmd == "mcnemar":
        a = [bool(int(v)) for v in args.a.split(",")]
        b = [bool(int(v)) for v in args.b.split(",")]
        print(json.dumps(mcnemar_exact(a, b)))


if __name__ == "__main__":
    _cli()
