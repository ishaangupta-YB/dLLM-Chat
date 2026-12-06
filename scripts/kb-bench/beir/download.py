"""Download BEIR test sets (corpus, queries, test qrels) and normalise them.

Writes bench/raw/beir/<name>/{corpus.jsonl,queries.jsonl,qrels/test.tsv,meta.json}.
Only queries with test qrels are kept. Downloaded files are treated as data.
Run: bench/.venv/bin/python -I scripts/kb-bench/beir/download.py [scifact nfcorpus fiqa]
"""
import hashlib, json, os, sys
import pandas as pd
from huggingface_hub import hf_hub_download

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..', '..'))
OUT = os.path.join(ROOT, 'bench', 'raw', 'beir')
DL = os.path.join(OUT, '_dl')

def main(names):
    for name in names:
        repo = f'BeIR/{name}'
        corpus_p = hf_hub_download(repo, 'corpus/corpus-00000-of-00001.parquet', repo_type='dataset', cache_dir=DL)
        queries_p = hf_hub_download(repo, 'queries/queries-00000-of-00001.parquet', repo_type='dataset', cache_dir=DL)
        qrels_p = hf_hub_download(f'{repo}-qrels', 'test.tsv', repo_type='dataset', cache_dir=DL)
        d = os.path.join(OUT, name)
        os.makedirs(os.path.join(d, 'qrels'), exist_ok=True)
        qrels = pd.read_csv(qrels_p, sep='\t', dtype={'query-id': str, 'corpus-id': str, 'score': int})
        qrels.to_csv(os.path.join(d, 'qrels', 'test.tsv'), sep='\t', index=False)
        corpus = pd.read_parquet(corpus_p)
        queries = pd.read_parquet(queries_p)
        qids = set(qrels['query-id'])
        h = hashlib.sha256()
        with open(os.path.join(d, 'corpus.jsonl'), 'w', encoding='utf-8') as f:
            for _id, title, text in zip(corpus['_id'], corpus['title'].fillna(''), corpus['text'].fillna('')):
                line = json.dumps({'_id': str(_id), 'title': str(title), 'text': str(text)}, ensure_ascii=False)
                h.update(line.encode()); f.write(line + '\n')
        n_q = 0
        with open(os.path.join(d, 'queries.jsonl'), 'w', encoding='utf-8') as f:
            for qid, text in zip(queries['_id'].astype(str), queries['text'].fillna('')):
                if qid not in qids: continue
                f.write(json.dumps({'_id': qid, 'text': str(text)}, ensure_ascii=False) + '\n'); n_q += 1
        meta = {'name': name, 'corpus_docs': len(corpus), 'queries_with_test_qrels': n_q,
                'qrels_rows': len(qrels), 'qrels_queries': len(qids), 'corpus_sha256': h.hexdigest(),
                'columns': {'corpus': list(corpus.columns), 'queries': list(queries.columns)},
                'score_values': sorted(int(x) for x in qrels['score'].unique())}
        json.dump(meta, open(os.path.join(d, 'meta.json'), 'w'), indent=1)
        print(json.dumps(meta))

if __name__ == '__main__':
    main(sys.argv[1:] or ['scifact', 'nfcorpus', 'fiqa'])
