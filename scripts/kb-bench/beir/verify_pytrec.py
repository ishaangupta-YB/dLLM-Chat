"""Check the TS metrics against pytrec_eval on one or more runs.

Usage: bench/.venv/bin/python -I scripts/kb-bench/beir/verify_pytrec.py <set> <config> [<config> ...]
Reads bench/runs/beir/<set>/<config>.{trec,json} and bench/raw/beir/<set>/qrels/test.tsv.
The TREC file's scores strictly decrease with rank, so pytrec_eval sees the same ranking.
Also reports BEIR's ignore_identical_ids effect (docs whose id equals the query id).
"""
import json, os, sys
import pytrec_eval

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..', '..'))
name = sys.argv[1]
qrels = {}
with open(os.path.join(ROOT, 'bench/raw/beir', name, 'qrels/test.tsv')) as f:
    next(f)
    for line in f:
        q, d, s = line.rstrip('\n').split('\t')
        qrels.setdefault(q, {})[d] = int(s)
for cfg in sys.argv[2:]:
    base = os.path.join(ROOT, 'bench/runs/beir', name, cfg)
    run = {}
    with open(base + '.trec') as f:
        for line in f:
            q, _, d, r, s, _ = line.split()
            run.setdefault(q, {})[d] = float(s)
    ts = json.load(open(base + '.json'))
    ev = pytrec_eval.RelevanceEvaluator(qrels, {'ndcg_cut.10', 'recall.100', 'recip_rank'})
    res = ev.evaluate(run)
    worst = {'ndcg': 0.0, 'recall': 0.0}
    for p in ts['perQuery']:
        r = res.get(p['id'], {'ndcg_cut_10': 0.0, 'recall_100': 0.0})
        worst['ndcg'] = max(worst['ndcg'], abs(r['ndcg_cut_10'] - p['ndcg10']))
        worst['recall'] = max(worst['recall'], abs(r['recall_100'] - p['recall100']))
    n = len(ts['perQuery'])
    mean_nd = sum(res.get(p['id'], {'ndcg_cut_10': 0})['ndcg_cut_10'] for p in ts['perQuery']) / n
    mean_rc = sum(res.get(p['id'], {'recall_100': 0})['recall_100'] for p in ts['perQuery']) / n
    ident = sum(1 for q, docs in run.items() if q in docs)
    ident_rel = sum(1 for q, docs in run.items() if q in docs and qrels.get(q, {}).get(q, 0) > 0)
    print(json.dumps({'set': name, 'config': cfg, 'ts_ndcg10': round(ts['ndcg10'], 6), 'pytrec_ndcg10': round(mean_nd, 6),
                      'max_abs_diff_ndcg10_per_query': worst['ndcg'], 'ts_recall100': round(ts['recall100'], 6),
                      'pytrec_recall100': round(mean_rc, 6), 'max_abs_diff_recall100_per_query': worst['recall'],
                      'queries_retrieving_own_id': ident, 'of_which_relevant': ident_rel}))
