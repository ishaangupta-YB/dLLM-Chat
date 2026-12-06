"""Effect of gpt-oss reasoning_effort (low vs medium) and max_tokens on the FRAMES autorater, on the
first N items of the HotpotQA validation study (run validate_hotpot.py first).

    bench/.venv/bin/python -I scripts/kb-bench/judge/effort_check.py [--n 60]
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "analysis"))

import judge as J  # noqa: E402
import llm  # noqa: E402
import prompts  # noqa: E402
import stats  # noqa: E402

ITEMS = HERE.parents[2] / "bench/judge-validation/hotpot/items.jsonl"


async def main_async(n: int) -> None:
    items = [json.loads(l) for l in ITEMS.read_text().splitlines()][:n]
    client = llm.make_client()
    configs = {"low/4000": {"reasoning_effort": "low"}, "medium/4000": {"reasoning_effort": "medium"}, "low/300": {"reasoning_effort": "low", "max_tokens": 300}}
    res = {}
    for name, params in configs.items():
        llm.PHASE.set(f"effort:{name}")
        outs = await asyncio.gather(*(llm.chat(client, prompts.frames_prompt(it["question"], J.strip_citations(it["candidate"]), it["answers"][0]),
                                               system=prompts.FRAMES_SYSTEM, **params) for it in items), return_exceptions=True)
        dec = [None if isinstance(o, BaseException) else prompts.parse_frames(o["content"]) for o in outs]
        res[name] = {
            "decisions": dec,
            "null_content": sum(1 for o in outs if not isinstance(o, BaseException) and not o["content"]),
            "errors": sum(1 for o in outs if isinstance(o, BaseException)),
            "completion_tokens": sum((o["usage"] or {}).get("completion_tokens", 0) for o in outs if not isinstance(o, BaseException)),
        }
    base = res["low/4000"]["decisions"]
    rule = [it["rule_contains"] for it in items]
    for name, r in res.items():
        pairs = [(a, b) for a, b in zip(base, r["decisions"]) if a is not None and b is not None]
        rp = [(a, b) for a, b in zip(r["decisions"], rule) if a is not None]
        print(f"{name:12s} parsed={sum(d is not None for d in r['decisions'])}/{n} null_content={r['null_content']} errors={r['errors']} "
              f"completion_tokens={r['completion_tokens']} agree_with_low={sum(a == b for a, b in pairs)}/{len(pairs)} "
              f"kappa_vs_contains={stats.cohen_kappa([a for a, _ in rp], [b for _, b in rp])['kappa']:.3f}")
    print(json.dumps(llm.USAGE.as_dict()["by_phase"], indent=1))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--n", type=int, default=60)
    asyncio.run(main_async(ap.parse_args().n))


if __name__ == "__main__":
    main()
