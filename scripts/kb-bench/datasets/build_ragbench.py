"""Build `ragbench-techqa` and `ragbench-covidqa` (optional). Usage: bench/.venv/bin/python -I scripts/kb-bench/datasets/build_ragbench.py"""
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *
import pandas as pd

rev = json.load(open(os.path.join(RAW, 'ragbench', 'revision.json')))
SCORES = ['adherence_score', 'relevance_score', 'utilization_score', 'completeness_score', 'trulens_groundedness', 'trulens_context_relevance',
          'ragas_faithfulness', 'ragas_context_relevance', 'gpt3_adherence', 'gpt3_context_relevance', 'gpt35_utilization']
def f(v):
    try: return float(v)
    except Exception: return str(v).strip().lower() == 'true' if str(v).strip().lower() in ('true', 'false') else str(v)

for sub in ('techqa', 'covidqa'):
    name = f'ragbench-{sub}'
    df = pd.read_parquet(os.path.join(RAW, 'ragbench', 'hf', sub, 'test-00000-of-00001.parquet'))
    # ids are not guaranteed unique (techqa): key = "<id>" or "<id>#<occurrence>" in file order
    seen, keys = {}, []
    for i in df['id']:
        seen[i] = seen.get(i, 0) + 1
        keys.append(str(i) if seen[i] == 1 else f'{i}#{seen[i]}')
    df['key'] = keys
    byk = {r['key']: r for _, r in df.iterrows()}
    man = load_manifest(name)
    if man:
        picks = [(i['id'][len(name) + 1:], i['type'], i['split']) for i in man['items']]; note = man['notes']
    else:
        strat = [(k, 'adherent' if str(r['adherence_score']).lower() == 'true' else 'not-adherent') for k, r in byk.items()]
        picks = stratified_sample(strat, None, 100, 30)
        note = ('galileo-ai/ragbench test split; 100 sampled stratified by the annotator adherence_score (adherent / not-adherent), largest-remainder allocation, '
                'seeded shuffle random.Random(2026); 30 dev / 70 test. No gold answer exists: answers=[] and tag judge-only; meta.reference_response is the original LLM response '
                '(NOT a gold answer). Item id = ragbench-<sub>-<dataset id> (suffix #n for repeated ids).')
    docs, items = [], []
    for k, typ, sp in picks:
        r = byk[k]
        col = f'{name}-{k}'
        ds = [str(x) for x in r['documents']]
        names = []
        for j, d in enumerate(ds):
            names.append(f'doc-{j}.md')
            docs.append({'name': f'doc-{j}.md', 'mime': 'text/markdown', 'text': d, 'collection': col})
        items.append({'id': col, 'question': str(r['question']).strip(), 'answers': [], 'goldDocs': [], 'tags': ['judge-only', typ], 'type': typ, 'split': sp,
                      'collection': col, 'meta': {'reference_response': str(r['response']), 'generation_model': str(r['generation_model_name']),
                                                  'annotation': {s: f(r[s]) for s in SCORES}, 'ragbench_id': str(r['id'])}})
        del items[-1]['goldDocs']
    es = {'name': name, 'licence': 'CC BY-4.0 (galileo-ai/ragbench; subset texts keep their source licences)',
          'source': f"galileo-ai/ragbench config={sub} split=test revision={rev['revision']}; seed 2026", 'docs': docs, 'items': items}
    # answers=[] without unanswerable is intentional here (judge-only): relax the generic check
    for it in items: it['unanswerable'] = False
    tmp = {**es, 'items': [{**i, 'answers': ['_']} for i in items]}
    validate(tmp, 'ragbench')
    for it in items: del it['unanswerable']
    write_set(name, es)
    write_set(name + '-mini', make_mini(es, 8, True))
    m = write_manifest(name, es['source'], [{'id': i['id'], 'split': i['split'], 'type': i['type']} for i in items], note, {'stats': {'docs': doc_stats(docs)}})
    print(name, json.dumps(m['counts']), json.dumps(m['stats']))
