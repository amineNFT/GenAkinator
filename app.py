"""GenLayer Genie — Flask backend.

Hybrid architecture:
  * Groq (fast LLM, sub-second) handles the interactive yes/no Q&A loop
    via /api/groq/next.
  * GenLayer (multi-validator consensus, ~10-30s) is invoked once per game
    via /api/final-guess to produce the on-chain, consensus-validated
    final guess.

This keeps gameplay snappy while preserving GenLayer's value-prop: the
authoritative guess is a real on-chain transaction signed off on by an
LLM committee.
"""

from __future__ import annotations

import json
import os
import shlex
import subprocess
import sys
import uuid
from pathlib import Path

import requests
from dotenv import load_dotenv
from flask import Flask, jsonify, request, send_from_directory

ROOT = Path(__file__).resolve().parent
load_dotenv(ROOT / ".env")

NODE_BIN = os.environ.get("GL_NODE_BIN", "node")
PLAY_SCRIPT = ROOT / "scripts" / "gl_play.mjs"
NETWORK = os.environ.get("GENLAYER_NETWORK", "studionet").strip() or "studionet"
HELPER_TIMEOUT_S = int(os.environ.get("GENIE_HELPER_TIMEOUT_S", "120"))

GROQ_API_KEY = os.environ.get("GROQ_API_KEY", "").strip()
GROQ_MODEL = os.environ.get("GROQ_MODEL", "llama-3.3-70b-versatile").strip()
GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"

MAX_ROUNDS = int(os.environ.get("GENIE_MAX_ROUNDS", "10"))

app = Flask(__name__, static_folder=str(ROOT / "static"), static_url_path="")


# ---- helpers -------------------------------------------------------------


def _run_helper(args: list[str]) -> dict:
    """Invoke gl_play.mjs and return the parsed JSON it printed on stdout."""
    if not PLAY_SCRIPT.exists():
        return {"error": f"helper script not found: {PLAY_SCRIPT}"}

    cmd = [NODE_BIN, str(PLAY_SCRIPT), *args]
    env = os.environ.copy()
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=HELPER_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        return {"error": "helper timed out", "cmd": " ".join(shlex.quote(c) for c in cmd)}

    out = (proc.stdout or "").strip()
    err = (proc.stderr or "").strip()
    if not out:
        return {
            "error": "helper produced no output",
            "stderr": err[-2000:],
            "returncode": proc.returncode,
        }
    try:
        data = json.loads(out)
    except json.JSONDecodeError:
        return {
            "error": "helper output was not valid JSON",
            "stdout": out[-2000:],
            "stderr": err[-2000:],
            "returncode": proc.returncode,
        }
    if isinstance(data, dict) and err:
        data["_stderr_tail"] = err[-1000:]
    return data


def _groq_chat(messages: list[dict], temperature: float = 0.5, max_tokens: int = 200) -> dict:
    """Call Groq's OpenAI-compatible chat completions endpoint."""
    if not GROQ_API_KEY:
        return {"error": "GROQ_API_KEY is not set"}
    try:
        resp = requests.post(
            GROQ_URL,
            headers={
                "Authorization": f"Bearer {GROQ_API_KEY}",
                "Content-Type": "application/json",
            },
            json={
                "model": GROQ_MODEL,
                "messages": messages,
                "temperature": temperature,
                "max_tokens": max_tokens,
                "response_format": {"type": "json_object"},
            },
            timeout=15,
        )
    except requests.RequestException as e:
        return {"error": f"Groq request failed: {e}"}
    if resp.status_code != 200:
        return {
            "error": f"Groq HTTP {resp.status_code}",
            "body": resp.text[-500:],
        }
    try:
        body = resp.json()
        content = body["choices"][0]["message"]["content"]
    except Exception as e:
        return {"error": f"Groq response parse: {e}", "body": resp.text[-500:]}
    return {"content": content}


def _format_history(history: list[dict]) -> str:
    if not history:
        return "(no questions asked yet)"
    return "\n".join(
        f"Q{i + 1}: {h.get('q', '')}\nA{i + 1}: {h.get('a', '')}"
        for i, h in enumerate(history)
    )


# ---- routes --------------------------------------------------------------


@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/api/config")
def api_config():
    return jsonify(
        {
            "network": NETWORK,
            "contract": os.environ.get("GENIE_CONTRACT_ADDRESS", ""),
            "max_rounds": MAX_ROUNDS,
            "configured": bool(
                os.environ.get("GENLAYER_PRIVATE_KEY")
                and os.environ.get("GENIE_CONTRACT_ADDRESS")
                and GROQ_API_KEY
            ),
        }
    )


@app.post("/api/start")
def api_start():
    """Start a new game. Returns a fresh game_id and the first Groq question."""
    body = request.get_json(silent=True) or {}
    category = (body.get("category") or "").strip()
    if not category:
        return jsonify({"error": "category is required"}), 400

    game_id = body.get("game_id") or uuid.uuid4().hex[:16]

    system = (
        "You are a Genie playing a 20-questions guessing game. The user is "
        f"thinking of a specific {category}. Ask ONE highly-discriminating "
        "yes/no question that will best narrow the search. Respond with ONLY "
        'a JSON object: {"action": "ask", "text": "<your yes/no question>"}'
    )
    result = _groq_chat(
        [
            {"role": "system", "content": system},
            {"role": "user", "content": f"Category: {category}. No questions asked yet. Ask the most discriminating opening yes/no question."},
        ],
        temperature=0.7,
    )
    if "error" in result:
        return jsonify({"error": result["error"], "detail": result.get("body")}), 502

    parsed = _parse_groq_move(result["content"])
    return jsonify(
        {
            "game_id": game_id,
            "category": category,
            "round": 1,
            "max_rounds": MAX_ROUNDS,
            "action": parsed["action"],
            "current": parsed["text"],
        }
    )


@app.post("/api/groq/next")
def api_groq_next():
    """
    Take the running history + latest answer and ask Groq for the next move.
    Returns either {action: "ask", text: "..."} to continue, or
    {action: "handoff"} signalling the client should now invoke the GenLayer
    consensus to produce the final guess.
    """
    body = request.get_json(silent=True) or {}
    category = (body.get("category") or "").strip()
    history = body.get("history") or []
    if not category or not isinstance(history, list):
        return jsonify({"error": "category and history are required"}), 400

    round_num = len(history) + 1
    rounds_left = MAX_ROUNDS - len(history)

    if rounds_left <= 0:
        # Hard cap: force handoff. No need to call Groq.
        return jsonify(
            {
                "action": "handoff",
                "round": round_num,
                "max_rounds": MAX_ROUNDS,
                "reason": "round budget exhausted",
            }
        )

    history_str = _format_history(history)
    system = (
        "You are a Genie playing a 20-questions guessing game. Decide your "
        "next move. Respond with ONLY a JSON object on a single line, in "
        "EXACTLY one of these forms:\n"
        '  {"action": "ask", "text": "<your next yes/no question>"}\n'
        '  {"action": "handoff"}\n'
        "Choose 'handoff' when you are confident enough (>= 75%) that the "
        "evidence so far points to a single specific entity, OR when "
        "additional questions would not meaningfully narrow the field. "
        "Otherwise choose 'ask' with the most discriminating yes/no "
        "question. Do NOT repeat earlier questions. Be concise."
    )
    user = (
        f"Category: {category}\n"
        f"Round: {round_num} of {MAX_ROUNDS} (rounds left: {rounds_left})\n\n"
        f"Q&A so far:\n{history_str}\n\n"
        "Decide: ask another question, or hand off to the on-chain consensus."
    )

    result = _groq_chat(
        [{"role": "system", "content": system}, {"role": "user", "content": user}],
        temperature=0.6,
    )
    if "error" in result:
        return jsonify({"error": result["error"], "detail": result.get("body")}), 502

    parsed = _parse_groq_move(result["content"])
    if rounds_left <= 1 and parsed["action"] == "ask":
        # Last round budget — let the next answer trigger handoff.
        pass

    return jsonify(
        {
            "action": parsed["action"],
            "current": parsed["text"] if parsed["action"] == "ask" else None,
            "round": round_num,
            "max_rounds": MAX_ROUNDS,
        }
    )


@app.post("/api/final-guess")
def api_final_guess():
    """
    Hand off the full Q&A transcript to GenLayer. This is the single on-chain
    transaction per game: validators independently produce a guess and reach
    consensus via the equivalence principle.
    """
    body = request.get_json(silent=True) or {}
    game_id = (body.get("game_id") or "").strip()
    category = (body.get("category") or "").strip()
    history = body.get("history") or []
    if not game_id or not category:
        return jsonify({"error": "game_id and category are required"}), 400
    if not isinstance(history, list):
        return jsonify({"error": "history must be a list"}), 400

    history_json = json.dumps(history, separators=(",", ":"))
    data = _run_helper(["guess", game_id, category, history_json])
    data.setdefault("game_id", game_id)
    return jsonify(data)


@app.post("/api/confirm")
def api_confirm():
    body = request.get_json(silent=True) or {}
    game_id = (body.get("game_id") or "").strip()
    correct = bool(body.get("correct"))
    if not game_id:
        return jsonify({"error": "game_id is required"}), 400
    data = _run_helper(["confirm", game_id, "true" if correct else "false"])
    data.setdefault("game_id", game_id)
    return jsonify(data)


@app.get("/api/state/<game_id>")
def api_state(game_id: str):
    data = _run_helper(["state", game_id])
    data.setdefault("game_id", game_id)
    return jsonify(data)


# ---- groq response parsing ----------------------------------------------


def _parse_groq_move(content: str) -> dict:
    """Parse a Groq JSON response into a normalised {action, text} dict."""
    s = (content or "").strip()
    if s.startswith("```"):
        s = s.strip("`")
        nl = s.find("\n")
        if nl > -1:
            s = s[nl + 1 :]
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
        return {"action": "ask", "text": s[:200] or "Is it alive?"}

    action = str(obj.get("action", "ask")).lower().strip()
    if action not in ("ask", "handoff", "guess"):
        action = "ask"
    if action == "guess":
        # Treat a Groq "guess" decision as a handoff to GenLayer consensus.
        action = "handoff"
    text = str(obj.get("text", "")).strip()
    if action == "ask" and not text:
        text = "Is it alive?"
    return {"action": action, "text": text}


def main():
    port = int(os.environ.get("PORT", "5000"))
    host = os.environ.get("HOST", "127.0.0.1")
    debug = os.environ.get("FLASK_DEBUG", "0") == "1"
    print(
        f"[genie] http://{host}:{port}  network={NETWORK}  "
        f"groq={'configured' if GROQ_API_KEY else 'MISSING'}",
        file=sys.stderr,
    )
    app.run(host=host, port=port, debug=debug)


if __name__ == "__main__":
    main()
