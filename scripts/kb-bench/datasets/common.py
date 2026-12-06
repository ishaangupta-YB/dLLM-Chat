"""Shared helpers for the benchmark dataset builders (seed 2026, manifests, stats)."""
import json, os, random, re, statistics, datetime, unicodedata
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..', '..'))
RAW = os.path.join(ROOT, 'bench', 'raw')
SETS = os.path.join(ROOT, 'bench', 'sets')
MANIFESTS = os.path.join(ROOT, 'tests', 'eval', 'manifests')
SEED = 2026

def largest_remainder(total, weights):
    """Allocate `total` integers proportionally to weights (dict key->weight)."""
    s = sum(weights.values())
    raw = {k: total * w / s for k, w in weights.items()}
    base = {k: int(v) for k, v in raw.items()}
    left = total - sum(base.values())
    for k in sorted(raw, key=lambda k: (-(raw[k] - base[k]), str(k)))[:left]:
        base[k] += 1
    return base

def stratified_sample(rows, key, n, n_dev, seed=SEED):
    """rows: list of (id, stratum). Returns list of (id, stratum, split), deterministic.
    Within each stratum: seeded shuffle (rows sorted by id first), take the largest-remainder share,
    then the first share_dev (largest-remainder again) of the shuffled picks are dev."""
    rng = random.Random(seed)
    strata = {}
    for r in sorted(rows, key=lambda r: str(r[0])):
        strata.setdefault(r[1], []).append(r[0])
    quota = largest_remainder(n, {k: len(v) for k, v in strata.items()})
    devq = largest_remainder(n_dev, quota)
    out = []
    for k in sorted(strata, key=str):
        ids = strata[k][:]
        rng.shuffle(ids)
        pick = ids[:quota[k]]
        for i, x in enumerate(pick):
            out.append((x, k, 'dev' if i < devq[k] else 'test'))
    return out

def safe_name(title, ext='.md', used=None, maxlen=120):
    s = unicodedata.normalize('NFC', title).strip()
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', s)
    s = re.sub(r'\s+', ' ', s).strip(' .') or 'untitled'
    s = s[:maxlen].rstrip(' .')
    name = s + ext
    if used is not None:
        base, n = s, 2
        while name.lower() in used:
            name = f'{base} ({n}){ext}'
            n += 1
        used.add(name.lower())
    return name

def pct(xs, p):
    xs = sorted(xs)
    if not xs: return 0
    return xs[min(len(xs) - 1, int(round(p * (len(xs) - 1))))]

def doc_stats(docs):
    lens = [len(d['text']) for d in docs if 'text' in d]
    if not lens: return {'docs': len(docs)}
    return {'docs': len(docs), 'total_chars': sum(lens), 'p50': int(statistics.median(lens)), 'p95': pct(lens, .95), 'max': max(lens)}

def load_manifest(name):
    p = os.path.join(MANIFESTS, name + '.json')
    return json.load(open(p, encoding='utf-8')) if os.path.exists(p) else None

def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')

def write_manifest(name, source, items, notes, extra=None):
    counts = {'items': len(items)}
    for sp in ('dev', 'test'):
        counts[sp] = sum(1 for i in items if i['split'] == sp)
    bytype = {}
    for i in items:
        bytype.setdefault(i['type'], {'dev': 0, 'test': 0})[i['split']] += 1
    counts['by_type'] = bytype
    m = {'set': name, 'source': source, 'seed': SEED, 'built_at': now(), 'counts': counts, 'items': items, 'notes': notes}
    if extra: m.update(extra)
    os.makedirs(MANIFESTS, exist_ok=True)
    json.dump(m, open(os.path.join(MANIFESTS, name + '.json'), 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    return m

def write_set(name, es):
    os.makedirs(SETS, exist_ok=True)
    p = os.path.join(SETS, name + '.json')
    json.dump(es, open(p, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    return p

def validate(es, prefix, base_dir=SETS):
    """Validate an EvalSet dict against tests/eval/types.ts; returns evidence stats."""
    assert es['name'] and es['licence'] and isinstance(es['docs'], list) and isinstance(es['items'], list)
    ext = {'text/markdown': '.md', 'application/pdf': '.pdf', 'text/plain': '.txt'}
    seen = set()
    docs = {}
    for d in es['docs']:
        assert d['mime'] in ext and d['name'].endswith(ext[d['mime']]), d['name']
        assert ('text' in d) != ('path' in d), d['name']
        k = (d.get('collection', 'eval'), d['name'])
        assert k not in seen, k
        seen.add(k)
        if 'path' in d: assert os.path.exists(os.path.join(base_dir, d['path'])), d['path']
        docs[k] = d
    ids = set()
    tot = ok = 0
    nogold = 0
    for it in es['items']:
        assert it['id'] not in ids; ids.add(it['id'])
        assert it['id'].startswith(prefix + '-'), it['id']
        assert it.get('split') in ('dev', 'test')
        assert it['question'].strip()
        assert it.get('unanswerable') or it['answers'], it['id']
        col = it.get('collection', 'eval')
        for g in it.get('goldDocs', []):
            assert (col, g) in docs, (it['id'], g)
        for ev in it.get('evidence', []):
            tot += 1
            texts = [docs[(col, g)].get('text', '') for g in it.get('goldDocs', [])] or [d.get('text', '') for (c, _), d in docs.items() if c == col]
            if any(ev in t for t in texts): ok += 1
    return {'evidence_total': tot, 'evidence_verbatim': ok}

def make_mini(es, n=8, per_item_collections=False, name=None):
    bt = {}
    for i in es['items']:
        if i['split'] == 'dev': bt.setdefault(i.get('type'), []).append(i)
    dev = []
    while len(dev) < n and any(bt.values()):
        for k in sorted(bt, key=str):
            if bt[k] and len(dev) < n: dev.append(bt[k].pop(0))
    if per_item_collections:
        cols = {i.get('collection', 'eval') for i in dev}
        docs = [d for d in es['docs'] if d.get('collection', 'eval') in cols]
    else:
        docs = es['docs']
    return {**es, 'name': name or es['name'] + '-mini', 'docs': docs, 'items': dev}
