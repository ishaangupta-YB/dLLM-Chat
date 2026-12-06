"""Build `financebench`. Usage: bench/.venv/bin/python -I scripts/kb-bench/datasets/build_financebench.py
PDFs come from https://raw.githubusercontent.com/patronus-ai/financebench/main/pdfs/<doc_name>.pdf (untrusted; never opened by this script except via pdftotext for the evidence report)."""
import json, os, re, subprocess, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import *
import requests

UA = {'User-Agent': 'dllm-chat-bench/1.0 (research benchmark)'}
BASE = 'https://raw.githubusercontent.com/patronus-ai/financebench/main/pdfs/'
PDFS = os.path.join(RAW, 'financebench', 'pdfs')
os.makedirs(PDFS, exist_ok=True)
MAXB = 60 * 1024 * 1024
rev = json.load(open(os.path.join(RAW, 'financebench', 'revision.json')))
rows = [json.loads(l) for l in open(os.path.join(RAW, 'financebench', 'hf', 'financebench_merged.jsonl'), encoding='utf-8')]
byid = {r['financebench_id']: r for r in rows}

def get(doc):
    """Download (idempotent). Returns (ok, note)."""
    p = os.path.join(PDFS, doc + '.pdf')
    if os.path.exists(p) and os.path.getsize(p) > 1000: return True, ''
    for a in range(5):
        try:
            time.sleep(0.1)
            r = requests.get(BASE + doc + '.pdf', headers=UA, timeout=120, stream=True)
            if r.status_code == 404: return False, 'HTTP 404'
            if r.status_code != 200: time.sleep(2 ** a); continue
            n = int(r.headers.get('content-length') or 0)
            if n > MAXB: return False, f'skipped: {n} bytes > 60 MB'
            buf = b''.join(r.iter_content(1 << 20))
            if len(buf) > MAXB: return False, 'skipped > 60 MB'
            if not buf.startswith(b'%PDF'): return False, 'not a PDF'
            open(p, 'wb').write(buf)
            return True, ''
        except Exception as e:
            time.sleep(2 ** a)
    return False, 'request failed'

man = load_manifest('financebench')
failed = {}
if man:
    picks = [(i['id'].replace('financebench-', 'financebench_id_'), i['type'], i['split']) for i in man['items']]
    note = man['notes']
    for _, _, _ in picks: pass
else:
    avail = {}
    for doc in sorted({r['doc_name'] for r in rows}):
        ok, why = get(doc)   # need availability for every doc to sample only questions with a PDF
        avail[doc] = ok
        if not ok: failed[doc] = why
    cand = [(r['financebench_id'], r['question_type']) for r in rows if avail[r['doc_name']]]
    picks = stratified_sample(cand, None, 60, 20)
    note = ('Candidates = the 150 open questions whose PDF downloaded (<=60 MB); stratified by question_type (metrics-generated/domain-relevant/novel-generated), '
            'largest-remainder allocation, seeded shuffle random.Random(2026). Item id = financebench-<5-digit id>. '
            'PDFs of documents not needed by sampled questions are deleted after sampling.')
need = sorted({byid[i]['doc_name'] for i, _, _ in picks})
for doc in need:
    ok, why = get(doc)
    assert ok, (doc, why)
for f in os.listdir(PDFS):
    if f[:-4] not in need: os.remove(os.path.join(PDFS, f))

def txt(doc):
    return subprocess.run(['pdftotext', '-layout', os.path.join(PDFS, doc + '.pdf'), '-'], capture_output=True, text=True, timeout=300).stdout
norm = lambda s: re.sub(r'\s+', '', s)
extracted = {d: norm(txt(d)) for d in need}

docs, items = [], []
for doc in need:
    docs.append({'name': doc + '.pdf', 'mime': 'application/pdf', 'path': f'../raw/financebench/pdfs/{doc}.pdf', 'collection': doc})
ev_tot = ev_ok = 0
for fid, typ, sp in picks:
    r = byid[fid]
    evs = [e for e in r['evidence']]
    ev_text = [e['evidence_text'] for e in evs]
    for e in ev_text:
        ev_tot += 1
        ev_ok += norm(e) in extracted[r['doc_name']] if norm(e) else 0
    items.append({'id': 'financebench-' + fid.split('_')[-1], 'question': r['question'].strip(), 'answers': [str(r['answer']).strip()],
                  'evidence': ev_text, 'goldDocs': [r['doc_name'] + '.pdf'], 'collection': r['doc_name'], 'type': typ, 'split': sp,
                  'tags': [t for t in (typ, r['question_reasoning']) if t],
                  'meta': {'question_type': typ, 'question_reasoning': r['question_reasoning'], 'justification': r['justification'],
                           'evidence_pages': [e['evidence_page_num'] for e in evs], 'company': r['company'], 'doc_name': r['doc_name'],
                           'doc_type': r['doc_type'], 'doc_period': r['doc_period'], 'financebench_id': fid}})
es = {'name': 'financebench', 'licence': 'CC BY-NC 4.0 (PatronusAI/financebench); filings are public SEC documents',
      'source': f"PatronusAI/financebench financebench_merged.jsonl revision={rev['revision']} (open-source 150) + PDFs from github.com/patronus-ai/financebench pdfs/; seed 2026",
      'docs': docs, 'items': items}
validate(es, 'financebench')
write_set('financebench', es)
write_set('financebench-mini', make_mini(es, 8, True))
sizes = sorted(os.path.getsize(os.path.join(PDFS, d + '.pdf')) for d in need)
m = write_manifest('financebench', es['source'], [{'id': i['id'], 'split': i['split'], 'type': i['type']} for i in items], note,
                   {'stats': {'pdfs': len(need), 'pdf_bytes_total': sum(sizes), 'pdf_bytes_max': sizes[-1],
                              'evidence_total': ev_tot, 'evidence_in_pdftotext_whitespace_normalised': ev_ok},
                    'docs_not_downloaded': failed, 'pdf_docs': need})
print(json.dumps(m['counts']), json.dumps(m['stats']), failed)
