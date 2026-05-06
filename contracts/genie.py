# { "Depends": "py-genlayer:1jb45aa8ynh2a9c9xn3b7qqh8sm5q93hwfp7jqmwsfhh8jpz09h6" }
"""
Genie — multi-validator final-guess contract.

The off-chain client (Groq) handles the interactive yes/no Q&A. When the
client is ready, it submits the full Q&A transcript to this contract in a
single transaction. Each validator independently runs an LLM that produces
a structured guess; consensus is reached via the equivalence principle.

This keeps gameplay snappy (Groq sub-second) while preserving the core
GenLayer value-prop: the final answer is *agreed* on by an LLM committee,
recorded immutably on chain, and free of any single-LLM hallucination.
"""

from genlayer import *

import json
import typing


_GUESS_PROMPT = """You are a Genie playing a 20-questions guessing game.

Category: {category}

Q&A transcript so far (in order):
{history}

Given ONLY the answers above, identify the single most likely specific entity
the user is thinking of. Be specific (a named person / concrete object / named
place / titled work). Do not hedge with multiple options.

Respond with ONLY a JSON object on a single line, no markdown fences:
  {{"guess": "<single specific name>", "confidence": <integer 0-100>, "reasoning": "<one sentence>"}}
"""


_GUESS_PRINCIPLE = (
    "Each validator's answer is a JSON object with keys 'guess', "
    "'confidence', and 'reasoning'. Validators are equivalent if their "
    "'guess' values refer to the same specific entity (minor wording "
    "differences such as 'Albert Einstein' vs 'Einstein' or 'NYC' vs "
    "'New York City' are equivalent). 'confidence' must be within 30 "
    "points. 'reasoning' may be phrased differently but must be consistent "
    "with the same conclusion."
)


def _format_history(history) -> str:
    if not history:
        return "(no questions asked)"
    lines = []
    for i, h in enumerate(history, start=1):
        q = str(h.get("q", "")).strip() if isinstance(h, dict) else ""
        a = str(h.get("a", "")).strip() if isinstance(h, dict) else ""
        lines.append(f"Q{i}: {q}\nA{i}: {a}")
    return "\n".join(lines)


def _strip_fences(s: str) -> str:
    s = (s or "").strip()
    if s.startswith("```"):
        s = s.strip("`")
        nl = s.find("\n")
        if nl > -1:
            s = s[nl + 1 :]
        s = s.strip()
    return s


def _parse_guess(raw: str) -> dict:
    s = _strip_fences(raw)
    obj = None
    try:
        obj = json.loads(s)
    except Exception:
        start = s.find("{")
        end = s.rfind("}")
        if start >= 0 and end > start:
            try:
                obj = json.loads(s[start : end + 1])
            except Exception:
                obj = None
    if not isinstance(obj, dict):
        return {"guess": "unknown", "confidence": 0, "reasoning": s[:200] or "no parse"}
    guess = str(obj.get("guess", "")).strip() or "unknown"
    try:
        conf = int(obj.get("confidence", 0))
    except Exception:
        conf = 0
    conf = max(0, min(100, conf))
    reasoning = str(obj.get("reasoning", "")).strip()[:300]
    return {"guess": guess, "confidence": conf, "reasoning": reasoning}


class Genie(gl.Contract):
    # game_id -> JSON-encoded final result
    games: TreeMap[str, str]

    def __init__(self):
        pass

    @gl.public.view
    def ping(self) -> str:
        return "pong"

    @gl.public.view
    def get_state(self, game_id: str) -> str:
        if game_id in self.games:
            return self.games[game_id]
        return ""

    @gl.public.write
    def final_guess(
        self,
        game_id: str,
        category: str,
        history_json: str,
    ) -> typing.Any:
        """
        Run multi-validator consensus to produce the final guess given the
        full Q&A transcript. `history_json` is a JSON-encoded list of
        objects shaped like {"q": str, "a": str}.
        """
        category_clean = (category or "").strip() or "thing"

        try:
            history = json.loads(history_json) if history_json else []
            if not isinstance(history, list):
                history = []
        except Exception:
            history = []

        history_str = _format_history(history)

        def validator_guess() -> str:
            prompt = _GUESS_PROMPT.format(
                category=category_clean,
                history=history_str,
            )
            raw = gl.nondet.exec_prompt(prompt)
            parsed = _parse_guess(raw or "")
            return json.dumps(parsed, sort_keys=True)

        verdict_json = gl.eq_principle.prompt_comparative(
            validator_guess,
            principle=_GUESS_PRINCIPLE,
        )
        verdict = _parse_guess(verdict_json)

        result = {
            "game_id": game_id,
            "category": category_clean,
            "history": history,
            "guess": verdict["guess"],
            "confidence": verdict["confidence"],
            "reasoning": verdict["reasoning"],
            "status": "guessed",
            "outcome": None,  # set by confirm_guess
        }
        self.games[game_id] = json.dumps(result)
        return result

    @gl.public.write
    def confirm_guess(self, game_id: str, correct: bool) -> typing.Any:
        if game_id not in self.games:
            raise Exception(f"unknown game_id: {game_id}")
        state = json.loads(self.games[game_id])
        state["outcome"] = "won" if correct else "lost"
        state["status"] = "won" if correct else "lost"
        self.games[game_id] = json.dumps(state)
        return state
