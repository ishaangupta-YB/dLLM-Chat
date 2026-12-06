"""Download raw benchmark data into bench/raw/<dataset>/ (untrusted data; never executed)."""
import json, sys, os
from huggingface_hub import snapshot_download, HfApi
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..', '..'))
RAW = os.path.join(ROOT, 'bench', 'raw')
JOBS = {
    'hotpotqa': ('hotpotqa/hotpot_qa', ['distractor/validation-*.parquet', 'README.md']),
    'multihop-rag': ('yixuantt/MultiHopRAG', ['*.json', 'README.md']),
    'frames': ('google/frames-benchmark', ['test.tsv', 'README.md']),
    'financebench': ('PatronusAI/financebench', ['*.jsonl', 'README.md']),
    'ragbench': ('galileo-ai/ragbench', ['techqa/test-*.parquet', 'covidqa/test-*.parquet', 'README.md']),
}
def main(names):
    for n in names or JOBS:
        repo, pats = JOBS[n]
        d = os.path.join(RAW, n, 'hf')
        sha = HfApi().dataset_info(repo).sha
        snapshot_download(repo_id=repo, repo_type='dataset', revision=sha, allow_patterns=pats, local_dir=d)
        json.dump({'repo': repo, 'revision': sha}, open(os.path.join(RAW, n, 'revision.json'), 'w'))
        print(n, repo, sha)
main(sys.argv[1:])
