"""Build `hotpotqa` (pooled corpus) and `hotpotqa-oracle` (per-item gold paragraphs).
Usage: bench/.venv/bin/python -I scripts/kb-bench/datasets/build_hotpotqa.py
Re-runs use tests/eval/manifests/hotpotqa.json ids when it exists (delete it to re-sample)."""
import json, os, sys, collections
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *
import pandas as pd

rev = json.load(open(os.path.join(RAW, 'hotpotqa', 'revision.json')))
df = pd.read_parquet(os.path.join(RAW, 'hotpotqa', 'hf', 'distractor', 'validation-00000-of-00001.parquet'))
byid = {r['id']: r for _, r in df.iterrows()}
man = load_manifest('hotpotqa')
if man:
    picks = [(i['id'], i['type'], i['split']) for i in man['items']]
    strata_note = man['notes']
else:
    picks = stratified_sample([(r['id'], (r['type'], r['level'])) for r in byid.values()], None, 300, 100)
    picks = [(i, f'{k[0]}', sp) for i, k, sp in picks]
    strata_note = ('Stratified by (type, level); every validation row has level=hard so strata are bridge/comparison. '
                   'Largest-remainder allocation; seeded shuffle random.Random(2026) over id-sorted rows per stratum; first picks of each stratum shuffle are dev. '
                   'Pooled corpus: one doc per title, longest paragraph kept on conflict.')

# pooled corpus
paras = {}      # title -> set of texts
for qid, _, _ in picks:
    c = byid[qid]['context']
    for t, ss in zip(c['title'], c['sentences']):
        paras.setdefault(str(t), set()).add(''.join(ss).strip())
conflicts = {t: sorted(v, key=len) for t, v in paras.items() if len(v) > 1}
used = set()
name_of = {}
for t in sorted(paras):
    name_of[t] = safe_name(t, '.md', used)
best = {t: max(v, key=len) for t, v in paras.items()}
def mk(t, body): return {'name': name_of[t], 'mime': 'text/markdown', 'text': f'# {t}\n\n{body}'}
pooled_docs = [mk(t, best[t]) for t in sorted(paras, key=lambda t: name_of[t].lower())]

def item_for(qid, typ, sp, oracle):
    r = byid[qid]
    sf_titles = list(dict.fromkeys(str(t) for t in r['supporting_facts']['title']))
    ctx = {str(t): ss for t, ss in zip(r['context']['title'], r['context']['sentences'])}
    ev = []
    for t, sid in zip(r['supporting_facts']['title'], r['supporting_facts']['sent_id']):
        ss = ctx[str(t)]
        if int(sid) < len(ss) and ss[int(sid)].strip(): ev.append(ss[int(sid)].strip())
    ans = str(r['answer'])
    tags = [str(r['level'])]
    if ans.strip().lower() in ('yes', 'no'): tags.append('yesno')
    it = {'id': f'hotpot-{qid}', 'question': str(r['question']), 'answers': [ans], 'evidence': ev,
          'goldDocs': [name_of[t] for t in sf_titles], 'tags': tags, 'type': typ, 'split': sp}
    if oracle: it['collection'] = f'hotpot-{qid}'
    return it

items = [item_for(q, t, s, False) for q, t, s in picks]
es = {'name': 'hotpotqa', 'licence': 'CC BY-SA 4.0 (HotpotQA; Wikipedia text)',
      'source': f"hotpotqa/hotpot_qa config=distractor split=validation revision={rev['revision']}; seed 2026", 'docs': pooled_docs, 'items': items}
st = validate(es, 'hotpot')
write_set('hotpotqa', es)
write_set('hotpotqa-mini', make_mini(es, 8))

# oracle: per-item gold paragraphs (item's own paragraph text)
odocs, oitems = [], []
for q, t, s in picks:
    r = byid[q]
    it = item_for(q, t, s, True)
    ctx = {str(tt): ss for tt, ss in zip(r['context']['title'], r['context']['sentences'])}
    for tt in dict.fromkeys(str(x) for x in r['supporting_facts']['title']):
        d = mk(tt, ''.join(ctx[tt]).strip()); d['collection'] = it['collection']; odocs.append(d)
    oitems.append(it)
oes = {'name': 'hotpotqa-oracle', 'licence': es['licence'], 'source': es['source'] + ' (oracle: gold paragraphs only)', 'docs': odocs, 'items': oitems}
ost = validate(oes, 'hotpot')
write_set('hotpotqa-oracle', oes)
write_set('hotpotqa-oracle-mini', make_mini(oes, 8, True))

items_m = [{'id': i['id'], 'split': i['split'], 'type': i['type']} for i in items]
extra = {'stats': {'pooled': doc_stats(pooled_docs), 'oracle': doc_stats(odocs), 'evidence_pooled': st, 'evidence_oracle': ost,
                   'title_conflicts': len(conflicts), 'yesno_items': sum('yesno' in i['tags'] for i in items)}}
write_manifest('hotpotqa', es['source'], items_m, strata_note, extra)
write_manifest('hotpotqa-oracle', oes['source'], items_m, 'Same 300 ids as hotpotqa; collection per item.', {'stats': extra['stats']})
print(json.dumps(extra, indent=1)); print('conflict examples', list(conflicts)[:3])
