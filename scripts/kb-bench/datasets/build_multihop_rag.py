"""Build `multihop-rag`. Usage: bench/.venv/bin/python -I scripts/kb-bench/datasets/build_multihop_rag.py"""
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *

rev = json.load(open(os.path.join(RAW, 'multihop-rag', 'revision.json')))
corpus = json.load(open(os.path.join(RAW, 'multihop-rag', 'hf', 'corpus.json'), encoding='utf-8'))
queries = json.load(open(os.path.join(RAW, 'multihop-rag', 'hf', 'MultiHopRAG.json'), encoding='utf-8'))
used = set()
docs, name_of = [], {}
for a in corpus:
    n = safe_name(a['title'], '.md', used)
    name_of[a['title']] = n
    docs.append({'name': n, 'mime': 'text/markdown',
                 'text': f"# {a['title']}\n\nSource: {a['source']} · Published: {a['published_at']} · Category: {a['category']}\n\n{a['body']}"})
# queries have no ids: use the index in MultiHopRAG.json (stable for the pinned revision)
man = load_manifest('multihop-rag')
if man:
    picks = [(int(i['id'].split('-')[-1]), i['type'], i['split']) for i in man['items']]
    note = man['notes']
else:
    rows = [(i, q['question_type']) for i, q in enumerate(queries)]
    picks = [(i, k, s) for i, k, s in stratified_sample(rows, None, 300, 100)]
    note = ('Stratified by question_type (inference/comparison/temporal/null); ids are the 0-based index into MultiHopRAG.json at the pinned revision '
            '(the dataset has no ids); largest-remainder allocation; seeded shuffle random.Random(2026).')
items = []
for idx, typ, sp in picks:
    q = queries[idx]
    assert q['question_type'] == typ
    null = typ == 'null_query'
    it = {'id': f'multihop-{idx:04d}', 'question': q['query'], 'answers': [] if null else [q['answer']],
          'tags': [typ.replace('_query', '')], 'type': typ.replace('_query', ''), 'split': sp,
          'meta': {'question_type': typ}}
    if null: it['unanswerable'] = True; it['meta']['original_answer'] = q['answer']
    else:
        it['evidence'] = [e['fact'] for e in q['evidence_list']]
        it['goldDocs'] = list(dict.fromkeys(name_of[e['title']] for e in q['evidence_list']))
    items.append(it)
es = {'name': 'multihop-rag', 'licence': 'ODC-By (HF dataset card; MultiHop-RAG repo lists MIT); news articles remain (c) their publishers, research use',
      'source': f"yixuantt/MultiHopRAG corpus.json + MultiHopRAG.json revision={rev['revision']}; seed 2026", 'docs': docs, 'items': items}
st = validate(es, 'multihop')
write_set('multihop-rag', es)
write_set('multihop-rag-mini', make_mini(es, 8))
m = write_manifest('multihop-rag', es['source'], [{'id': i['id'], 'split': i['split'], 'type': i['type']} for i in items], note,
                   {'stats': {'corpus': doc_stats(docs), 'evidence': st, 'goldDocs_per_item_mean': round(sum(len(i.get('goldDocs', [])) for i in items if not i.get('unanswerable')) / sum(1 for i in items if not i.get('unanswerable')), 2)}})
print(json.dumps(m['counts']), json.dumps(m['stats']))
