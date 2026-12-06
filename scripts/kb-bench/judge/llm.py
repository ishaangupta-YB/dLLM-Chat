"""OpenAI-compatible clients for the Cloudflare Workers AI judge, with an on-disk cache,
retries with backoff, bounded concurrency and token accounting.

Everything goes through `CachingTransport`, an httpx transport under the openai SDK, so
RAGAS (via instructor) and our own prompts share one cache and one set of counters.

Cache key = sha256(url path + canonical JSON request body). The body carries the model, the
full messages (prompt) and every sampling parameter, so a change in any of them is a miss.
Files live in bench/cache/judge/<k[:2]>/<k>.json (request + response, for audit).

Judges (select with set_judge(), CLI --judge):
  cloudflare (default)  @cf/openai/gpt-oss-120b on Workers AI. Env CF_ID, CF_TOKEN (never printed).
  mercury               mercury-3 at https://api.inceptionlabs.ai/v1. The agent proxy injects the real
                        key, so the client sends "Bearer proxy-injected". Mercury clamps temperature
                        to [0.5, 1] (0 is silently reset to 1, with a `warning` field), so 0.5 is used.
The cache key covers the full request body, which holds the model id, so each judge model has its own
cache entries.
"""
from __future__ import annotations

import asyncio
import contextvars
import hashlib
import json
import os
import random
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

import httpx
from openai import AsyncOpenAI

REPO = Path(__file__).resolve().parents[3]
CACHE_DIR = Path(os.environ.get("JUDGE_CACHE_DIR", REPO / "bench" / "cache" / "judge"))

JUDGE_MODEL = "@cf/openai/gpt-oss-120b"  # current judge (set_judge changes it)
JUDGE_NAME = "cloudflare"
EMBED_MODEL = "@cf/baai/bge-m3"
CANDIDATE_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast"

# Judge sampling parameters (pinned; see reports/kb-bench/B3-judge.md).
JUDGE_PARAMS: dict[str, Any] = {
    "temperature": 0.0,
    "top_p": 1.0,
    "max_tokens": 4000,
    "reasoning_effort": "low",
}

JUDGES: dict[str, dict[str, Any]] = {
    "cloudflare": {"model": "@cf/openai/gpt-oss-120b", "params": {"temperature": 0.0, "top_p": 1.0, "max_tokens": 4000, "reasoning_effort": "low"}},
    # Mercury: temperature floor 0.5 (lib/ai/providers/mercury.ts MERCURY_TEMPERATURE; verified live:
    # 0.0 is reset to 1.0). Efforts instant|low|medium|high (lib/ai/registry.ts); "high" for judging.
    # Reasoning tokens count against max_tokens, hence 8000.
    "mercury": {"model": "mercury-3", "params": {"temperature": 0.5, "max_tokens": 8000, "reasoning_effort": "high"}},
}
MERCURY_BASE = "https://api.inceptionlabs.ai/v1"


def set_judge(name: str) -> None:
    global JUDGE_MODEL, JUDGE_NAME
    cfg = JUDGES[name]
    JUDGE_NAME = name
    JUDGE_MODEL = cfg["model"]
    JUDGE_PARAMS.clear()
    JUDGE_PARAMS.update(cfg["params"])


# Phase label for token accounting (set per metric by the caller).
PHASE: contextvars.ContextVar[str] = contextvars.ContextVar("judge_phase", default="other")
# Per-item usage accumulator (a dict shared by the item's tasks), or None.
ITEM: contextvars.ContextVar[dict | None] = contextvars.ContextVar("judge_item", default=None)


class QuotaExhausted(RuntimeError):
    """Workers AI refused with a non-transient quota error (e.g. code 4006, daily free neurons used up)."""


def base_url() -> str:
    acct = os.environ.get("CF_ID")
    if not acct or not os.environ.get("CF_TOKEN"):
        raise SystemExit("CF_ID and CF_TOKEN must be set in the environment")
    return f"https://api.cloudflare.com/client/v4/accounts/{acct}/ai/v1"


class Usage:
    """Counters per phase: calls, cache hits, prompt/completion tokens, wall seconds of live calls."""

    def __init__(self) -> None:
        self.by_phase: dict[str, dict[str, float]] = defaultdict(
            lambda: {"calls": 0, "cached": 0, "prompt_tokens": 0, "completion_tokens": 0, "neurons": 0.0, "live_seconds": 0.0, "errors": 0}
        )

    def add(self, phase: str, *, cached: bool, usage: dict | None, seconds: float = 0.0, error: bool = False) -> None:
        p = self.by_phase[phase]
        p["calls"] += 1
        p["cached"] += int(cached)
        p["errors"] += int(error)
        p["live_seconds"] += seconds
        if usage:
            p["prompt_tokens"] += int(usage.get("prompt_tokens") or 0)
            p["completion_tokens"] += int(usage.get("completion_tokens") or 0)
            p["neurons"] += float(usage.get("neurons") or 0.0)
        item = ITEM.get()
        if item is not None:
            item["calls"] = item.get("calls", 0) + 1
            item["cached"] = item.get("cached", 0) + int(cached)
            if usage:
                item["prompt_tokens"] = item.get("prompt_tokens", 0) + int(usage.get("prompt_tokens") or 0)
                item["completion_tokens"] = item.get("completion_tokens", 0) + int(usage.get("completion_tokens") or 0)

    def total(self) -> dict[str, float]:
        t: dict[str, float] = defaultdict(float)
        for p in self.by_phase.values():
            for k, v in p.items():
                t[k] += v
        return dict(t)

    def as_dict(self) -> dict:
        return {"by_phase": {k: dict(v) for k, v in self.by_phase.items()}, "total": self.total()}


USAGE = Usage()


def _canonical(body: bytes) -> str:
    try:
        return json.dumps(json.loads(body), sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    except Exception:
        return body.decode("utf8", "replace")


def _cacheable(path: str, data: dict) -> bool:
    if path.endswith("/embeddings"):
        return bool(data.get("data"))
    try:
        msg = data["choices"][0]["message"]
    except (KeyError, IndexError, TypeError):
        return False
    return msg.get("content") not in (None, "") or bool(msg.get("tool_calls"))


class CachingTransport(httpx.AsyncBaseTransport):
    """Disk cache + retries (429/5xx/network, exponential backoff with jitter, Retry-After) + semaphore.

    mode: "rw" read and write the cache; "write" never read (fresh calls) but store; "off" neither.
    salt: mixed into the key, so a fresh re-run (self-consistency) is stored separately.
    """

    def __init__(self, *, concurrency: int = 8, mode: str = "rw", salt: str = "", max_attempts: int = 8, timeout: float = 300.0):
        self.inner = httpx.AsyncHTTPTransport(retries=0)
        self.concurrency = concurrency
        self.mode = mode
        self.salt = salt
        self.max_attempts = max_attempts
        self.timeout = timeout
        self._sem: asyncio.Semaphore | None = None
        self._loop = None

    def _semaphore(self) -> asyncio.Semaphore:
        loop = asyncio.get_running_loop()
        if self._sem is None or self._loop is not loop:
            self._sem = asyncio.Semaphore(self.concurrency)
            self._loop = loop
        return self._sem

    def key(self, request: httpx.Request) -> str:
        path = request.url.path.split("/ai/v1", 1)[-1]
        raw = f"{self.salt}\n{path}\n{_canonical(request.content)}"
        return hashlib.sha256(raw.encode("utf8")).hexdigest()

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        await request.aread()
        path = request.url.path
        key = self.key(request)
        file = CACHE_DIR / key[:2] / f"{key}.json"
        phase = PHASE.get()
        if self.mode == "rw" and file.exists():
            try:
                rec = json.loads(file.read_text())
                USAGE.add(phase, cached=True, usage=rec["response"].get("usage"))
                return httpx.Response(200, json=rec["response"], request=request)
            except Exception:
                pass  # corrupt entry: refetch
        last_exc: Exception | None = None
        async with self._semaphore():
            for attempt in range(self.max_attempts):
                t0 = time.monotonic()
                try:
                    resp = await asyncio.wait_for(self.inner.handle_async_request(request), timeout=self.timeout)
                    body = await resp.aread()
                except (httpx.TransportError, asyncio.TimeoutError) as exc:
                    last_exc = exc
                    await asyncio.sleep(min(60, 2**attempt) + random.random())
                    continue
                dt = time.monotonic() - t0
                if resp.status_code == 429 and (b"4006" in body or b"daily free allocation" in body or b"quota" in body.lower()):
                    USAGE.add(phase, cached=False, usage=None, seconds=dt, error=True)
                    raise QuotaExhausted(body.decode("utf8", "replace")[:300])
                if resp.status_code == 429 or resp.status_code >= 500:
                    ra = resp.headers.get("retry-after")
                    wait = float(ra) if ra and ra.replace(".", "", 1).isdigit() else min(60, 2**attempt) + random.random()
                    USAGE.add(phase, cached=False, usage=None, seconds=dt, error=True)
                    await asyncio.sleep(wait)
                    last_exc = RuntimeError(f"HTTP {resp.status_code}")
                    continue
                headers = {k: v for k, v in resp.headers.items() if k.lower() not in ("content-encoding", "content-length", "transfer-encoding")}
                if resp.status_code != 200:
                    USAGE.add(phase, cached=False, usage=None, seconds=dt, error=True)
                    return httpx.Response(resp.status_code, content=body, headers=headers, request=request)
                try:
                    data = json.loads(body)
                except Exception:
                    last_exc = RuntimeError("non-JSON 200 response")
                    await asyncio.sleep(min(60, 2**attempt))
                    continue
                USAGE.add(phase, cached=False, usage=data.get("usage"), seconds=dt)
                if self.mode in ("rw", "write") and _cacheable(path, data):
                    file.parent.mkdir(parents=True, exist_ok=True)
                    tmp = file.with_suffix(".tmp")
                    tmp.write_text(json.dumps({"request": json.loads(request.content or b"{}"), "path": path.split("/ai/v1", 1)[-1], "response": data}, ensure_ascii=False))
                    tmp.replace(file)
                return httpx.Response(200, json=data, request=request)
        raise RuntimeError(f"judge request failed after {self.max_attempts} attempts: {last_exc}")


def make_client(*, concurrency: int = 8, mode: str = "rw", salt: str = "", provider: str | None = None) -> AsyncOpenAI:
    """Client for `provider` ("cloudflare" | "mercury"; default: the current judge's provider)."""
    provider = provider or JUDGE_NAME
    transport = CachingTransport(concurrency=concurrency, mode=mode, salt=salt)
    if provider == "mercury":
        url, key = MERCURY_BASE, "proxy-injected"
    else:
        url, key = base_url(), os.environ["CF_TOKEN"]
    return AsyncOpenAI(
        base_url=url,
        api_key=key,
        max_retries=0,  # retries live in the transport
        timeout=320.0,
        http_client=httpx.AsyncClient(transport=transport, timeout=320.0),
    )


async def chat(client: AsyncOpenAI, prompt: str, *, model: str | None = None, system: str | None = None, **params: Any) -> dict:
    """One chat completion with the current judge (or `model` with only `params`);
    returns {"content", "reasoning", "usage", "finish_reason", "warning"}."""
    model = model or JUDGE_MODEL
    p = {**JUDGE_PARAMS, **params} if model == JUDGE_MODEL else dict(params)
    messages = ([{"role": "system", "content": system}] if system else []) + [{"role": "user", "content": prompt}]
    extra = {}
    if "reasoning_effort" in p:
        extra["reasoning_effort"] = p.pop("reasoning_effort")
    r = await client.chat.completions.create(model=model, messages=messages, **p, **extra)
    m = r.choices[0].message
    return {
        "content": m.content,
        "reasoning": getattr(m, "reasoning_content", None) or (m.model_extra or {}).get("reasoning_content"),
        "usage": r.usage.model_dump() if r.usage else None,
        "finish_reason": r.choices[0].finish_reason,
        "warning": (r.model_extra or {}).get("warning"),
    }


def ragas_llm(client: AsyncOpenAI):
    """RAGAS 0.4 modern LLM: llm_factory(provider="openai", adapter auto → instructor, Mode.JSON)."""
    from ragas.llms import llm_factory

    return llm_factory(JUDGE_MODEL, provider="openai", client=client, **JUDGE_PARAMS)


def ragas_embeddings(client: AsyncOpenAI):
    from ragas.embeddings import OpenAIEmbeddings

    return OpenAIEmbeddings(client=client, model=EMBED_MODEL)
