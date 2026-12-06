"""Judge prompts that are not RAGAS metrics.

FRAMES_AUTORATER is copied verbatim from Krishna et al. 2024, "Fact, Fetch, and Reason: A Unified
Evaluation of Retrieval-Augmented Generation" (arXiv:2409.12941v3), Appendix, Figure 6
"Auto-rating Prompt" (System: "You are a helpful assistant."). Only the <<...>> placeholders are
substituted. Text fetched from https://arxiv.org/html/2409.12941v3 on 2026-12-06.
"""
from __future__ import annotations

import json
import re

FRAMES_SYSTEM = "You are a helpful assistant."

FRAMES_AUTORATER = """===Task===

I need your help in evaluating an answer provided by an LLM against a ground truth answer. Your task is to determine if the ground truth answer is present in the LLM’s response. Please analyze the provided data and make a decision.
===Instructions===
1. Carefully compare the "Predicted Answer" with the "Ground Truth Answer".
2. Consider the substance of the answers – look for equivalent information or correct answers. Do not focus on exact wording unless the exact wording is crucial to the meaning.
3. Your final decision should be based on whether the meaning and the vital facts of the "Ground Truth Answer" are present in the "Predicted Answer:"

===Input Data===
- Question: <<question>>
- Predicted Answer: <<LLM_response>>
- Ground Truth Answer: <<ground_truth_answer>>

===Output Format===
Provide your final evaluation in the following format:
"Explanation:" (How you made the decision?)
"Decision:" ("TRUE" or "FALSE" )

Please proceed with the evaluation."""


def frames_prompt(question: str, response: str, gold: str) -> str:
    return (
        FRAMES_AUTORATER.replace("<<question>>", question)
        .replace("<<LLM_response>>", response)
        .replace("<<ground_truth_answer>>", gold)
    )


_DECISION = re.compile(r"Decision\W{0,6}\s*\"?\(?\s*(TRUE|FALSE)\b", re.I)


def parse_frames(content: str | None) -> bool | None:
    """Last 'Decision: TRUE/FALSE' in the output (None when absent)."""
    if not content:
        return None
    m = _DECISION.findall(content)
    if m:
        return m[-1].upper() == "TRUE"
    tail = content.strip().split()[-1:] if content.strip() else []
    if tail and tail[0].strip('"*.').upper() in ("TRUE", "FALSE"):
        return tail[0].strip('"*.').upper() == "TRUE"
    return None


# Abstention judge (ours). Used for unanswerable items (correct = declined) and, as a
# diagnostic, on every item (false abstentions). Never sees a gold answer.
ABSTENTION_PROMPT = """You are grading a question-answering assistant that answers questions from a private document library.

Decide whether the assistant's response DECLINES to answer: i.e. it states or clearly implies that the documents/library/sources do not contain the requested information (or that it could not find it, or cannot determine it), and it does NOT commit to a substantive answer to the question that was asked.

Rules:
- DECLINES = true when the response says the information is not in the documents / not found / not specified / cannot be determined, even if it then mentions related facts that do not answer the question (e.g. "The documents do not cover the Atlas-5; they only describe the Atlas-7, whose battery is 9.6 kWh").
- DECLINES = false when the response gives a direct answer to the question, even if hedged ("probably X", "X, although the documents are not fully explicit").
- DECLINES = false for an empty or off-topic response that neither answers nor says the information is missing; set "kind" to "other" in that case.
- Judge only what the response says. Do not decide whether the information really exists.

Question: {question}

Response: {response}

Return only JSON: {{"declines": true or false, "kind": "declined" | "answered" | "other", "reason": "<one short sentence>"}}"""


def abstention_prompt(question: str, response: str) -> str:
    return ABSTENTION_PROMPT.format(question=question, response=response)


def parse_json_obj(content: str | None) -> dict | None:
    if not content:
        return None
    s = content.strip()
    s = re.sub(r"^```(?:json)?\s*|\s*```$", "", s)
    try:
        v = json.loads(s)
        return v if isinstance(v, dict) else None
    except Exception:
        m = re.search(r"\{.*\}", s, re.S)
        if m:
            try:
                v = json.loads(m.group(0))
                return v if isinstance(v, dict) else None
            except Exception:
                return None
    return None
