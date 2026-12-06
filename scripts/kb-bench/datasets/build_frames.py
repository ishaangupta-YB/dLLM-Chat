"""Build `frames`. Usage: bench/.venv/bin/python -I scripts/kb-bench/datasets/build_frames.py
Wikipedia extracts are cached in bench/raw/frames/wiki/ (the cache is the source of truth for rebuilds;
Wikipedia changes over time, so the revision ids are recorded in the manifest)."""
import ast, hashlib, json, os, re, sys, time, urllib.parse as up
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *
import pandas as pd, requests

UA = {'User-Agent': 'dllm-chat-bench/1.0 (research benchmark)'}
API = 'https://en.wikipedia.org/w/api.php'
WIKI = os.path.join(RAW, 'frames', 'wiki')
os.makedirs(WIKI, exist_ok=True)
rev = json.load(open(os.path.join(RAW, 'frames', 'revision.json')))
df = pd.read_csv(os.path.join(RAW, 'frames', 'hf', 'test.tsv'), sep='\t')
df['id'] = df['Unnamed: 0'].astype(int)
df['prim'] = df.reasoning_types.str.split('|').str[0].str.strip()
byid = {int(r['id']): r for _, r in df.iterrows()}

def title_of(url):
    """Requested article title (underscores->spaces, percent-decoded, fragment dropped) or None."""
    s = url.strip()
    if not re.match(r'^https?://', s): s = 'https://' + s
    p = up.urlparse(s)
    q = up.parse_qs(p.query)
    if p.path.startswith('/wiki/'): t = up.unquote(p.path[len('/wiki/'):])
    elif 'title' in q and not q['title'][0].startswith('Special:'): t = q['title'][0]
    elif 'search' in q: t = q['search'][0]
    else: return None
    t = t.split('#')[0].replace('_', ' ').strip()
    return t or None

def split_links(ls):
    # one dataset cell (item 231) holds several comma-joined URLs
    return [u for l in ls for u in re.split(r',\s*(?=https?://)', l)]

def fetch(title):
    f = os.path.join(WIKI, hashlib.sha1(title.encode()).hexdigest() + '.json')
    if os.path.exists(f): return json.load(open(f, encoding='utf-8'))
    params = {'action': 'query', 'format': 'json', 'formatversion': 2, 'redirects': 1, 'prop': 'extracts|revisions',
              'explaintext': 1, 'rvprop': 'ids|timestamp', 'titles': title}
    for attempt in range(10):
        wait = min(120, 5 * 2 ** attempt)
        try:
            time.sleep(0.25)
            r = requests.get(API, params=params, headers=UA, timeout=60)
            if r.status_code == 200:
                j = r.json(); break
            if r.status_code == 429 and r.headers.get('Retry-After', '').isdigit(): wait = max(wait, int(r.headers['Retry-After']))
        except Exception:
            pass
        time.sleep(wait)
    else:
        return {'requested': title, 'error': 'request failed'}
    pg = (j.get('query', {}).get('pages') or [{}])[0]
    out = {'requested': title}
    if pg.get('missing') or pg.get('invalid') or 'extract' not in pg:
        out['error'] = 'missing' if pg.get('missing') else 'no extract'
    else:
        rv = pg['revisions'][0]
        out.update({'title': pg['title'], 'pageid': pg['pageid'], 'revid': rv['revid'], 'timestamp': rv['timestamp'], 'extract': pg['extract'],
                    'redirected_from': [x['from'] for x in j['query'].get('redirects', [])]})
    json.dump(out, open(f, 'w', encoding='utf-8'), ensure_ascii=False)
    return out

HEAD = re.compile(r'^(={2,6})\s*(.*?)\s*\1\s*$')
def to_md(extract):
    out = []
    for line in extract.replace('\r\n', '\n').split('\n'):
        m = HEAD.match(line)
        out.append('#' * len(m.group(1)) + ' ' + m.group(2) if m else line)
    return re.sub(r'\n{3,}', '\n\n', '\n'.join(out)).strip()

man = load_manifest('frames')
if man:
    picks = [(i['id'], i['type'], i['split']) for i in man['items']]
    note = man['notes']
else:
    picks = stratified_sample([(int(i), r['prim']) for i, r in byid.items()], None, 150, 50)
    note = ('Stratum = primary reasoning type = the first type listed in `reasoning_types` (e.g. "Numerical reasoning | Temporal reasoning" -> "Numerical reasoning"); '
            'five strata (Multiple constraints, Numerical reasoning, Tabular reasoning, Temporal reasoning, Post processing). Item id = frames-<row index of test.tsv>. '
            'Largest-remainder allocation; seeded shuffle random.Random(2026). Wikipedia text fetched live (revision ids in `articles`), a documented deviation from the dataset snapshot.')
picks = [(int(str(p[0]).split('-')[-1]), p[1], p[2]) for p in picks]

pages, fails, art_rows = {}, [], {}
item_pages = {}
for n, (idx, typ, sp) in enumerate(picks):
    r = byid[idx]
    links = split_links(ast.literal_eval(r['wiki_links']))
    got = []
    for url in links:
        t = title_of(url)
        res = fetch(t) if t else {'requested': None, 'error': 'unparseable url'}
        if 'error' in res:
            fails.append({'item': idx, 'url': url, 'requested': res.get('requested'), 'error': res['error']}); continue
        pages.setdefault(res['pageid'], res)
        art_rows.setdefault(res['pageid'], {'url': set(), 'title': res['title'], 'revid': res['revid'], 'timestamp': res['timestamp']})['url'].add(url)
        if res['pageid'] not in got: got.append(res['pageid'])
    item_pages[idx] = got
    if n % 25 == 0: print(n, len(pages), len(fails), flush=True)

used = set(); name_of = {}
docs = []
for pid in sorted(pages, key=lambda p: pages[p]['title'].lower()):
    pg = pages[pid]
    name_of[pid] = safe_name(pg['title'], '.md', used)
    docs.append({'name': name_of[pid], 'mime': 'text/markdown', 'text': f"# {pg['title']}\n\n{to_md(pg['extract'])}"})
items = []
for idx, typ, sp in picks:
    r = byid[idx]
    items.append({'id': f'frames-{idx}', 'question': str(r['Prompt']).strip(), 'answers': [str(r['Answer']).strip()],
                  'goldDocs': [name_of[p] for p in item_pages[idx]], 'tags': [typ.lower().replace(' ', '-')], 'type': typ, 'split': sp,
                  'meta': {'reasoning_types': str(r['reasoning_types']), 'n_links': len(ast.literal_eval(r['wiki_links']))}})
es = {'name': 'frames', 'licence': 'Apache-2.0 (google/frames-benchmark); Wikipedia text CC BY-SA 4.0',
      'source': f"google/frames-benchmark split=test revision={rev['revision']} + English Wikipedia via MediaWiki API (fetched live; per-article revid in manifest); seed 2026",
      'docs': docs, 'items': items}
st = validate(es, 'frames')
write_set('frames', es)
write_set('frames-mini', make_mini(es, 8))
articles = [{'urls': sorted(a['url']), 'title': a['title'], 'doc': name_of[p], 'revid': a['revid'], 'timestamp': a['timestamp']} for p, a in art_rows.items()]
articles.sort(key=lambda a: a['title'].lower())
m = write_manifest('frames', es['source'], [{'id': i['id'], 'split': i['split'], 'type': i['type']} for i in items], note,
                   {'stats': {'corpus': doc_stats(docs), 'failed_links': len(fails), 'items_without_all_links': sum(1 for i in picks if len(item_pages[i[0]]) < len(set(map(title_of, split_links(ast.literal_eval(byid[i[0]]['wiki_links']))))))},
                    'failed': fails, 'articles': articles})
print(json.dumps(m['counts']), json.dumps(m['stats']))
