// Submit a Genie game move (start_game / submit_answer / confirm_guess) and
// poll for the resulting state.
//
// Usage:
//   node scripts/gl_play.mjs start   <game_id> <category>
//   node scripts/gl_play.mjs answer  <game_id> <yes|no|probably|probably not|unknown>
//   node scripts/gl_play.mjs confirm <game_id> <true|false>
//   node scripts/gl_play.mjs state   <game_id>
//
// Always emits a single JSON object on stdout, e.g.:
//   {"status":"asking","current":"Is it a person?","round":1,...}
//   {"status":"pending","tx_hash":"0x...","note":"helper global timeout"}

import "dotenv/config";
import { createClient, createAccount, abi } from "genlayer-js";
const { calldata } = abi;
import * as chains from "genlayer-js/chains";

const NETWORK = (process.env.GENLAYER_NETWORK || "studionet").trim();
const PK = process.env.GENLAYER_PRIVATE_KEY;
const ADDR = process.env.GENIE_CONTRACT_ADDRESS;

function fail(msg, code = 1) {
  process.stdout.write(JSON.stringify({ error: msg }));
  process.exit(code);
}

if (!PK || !PK.startsWith("0x") || PK.length !== 66) {
  fail("GENLAYER_PRIVATE_KEY must be a 0x-prefixed 32-byte hex string");
}
if (!ADDR || !ADDR.startsWith("0x")) {
  fail("GENIE_CONTRACT_ADDRESS not set — deploy with `node scripts/gl_deploy.mjs` first");
}

const chain = chains[NETWORK];
if (!chain) {
  fail(`unknown GENLAYER_NETWORK="${NETWORK}"`);
}

const account = createAccount(PK);
const client = createClient({ chain, account });

const [, , cmd, ...rest] = process.argv;

// Hard global timeout so a slow RPC never hangs the helper indefinitely.
// Studio LLM rounds can take 20-30s under load; default to 90s.
const TIMEOUT_MS = Number(process.env.GENIE_HELPER_TIMEOUT_MS || 90_000);
const globalTimer = setTimeout(() => {
  process.stderr.write(`[gl_play] global ${TIMEOUT_MS}ms timeout — bailing\n`);
  try {
    process.stdout.write(
      JSON.stringify({ status: "pending", note: "helper global timeout" }),
    );
  } catch {}
  process.exit(0);
}, TIMEOUT_MS);
if (typeof globalTimer.unref === "function") globalTimer.unref();

async function readStateOnce(gameId) {
  const raw = await client.readContract({
    address: ADDR,
    functionName: "get_state",
    args: [gameId],
    // Read the latest non-final state so we see writes immediately after
    // they're ACCEPTED, without waiting for FINALIZED.
    transactionHashVariant: "latest-nonfinal",
  });
  return raw;
}

async function readState(gameId, { retries = 6, intervalMs = 1500 } = {}) {
  for (let i = 0; i < retries; i++) {
    try {
      const raw = await readStateOnce(gameId);
      if (raw) {
        if (typeof raw === "string") {
          try {
            return JSON.parse(raw);
          } catch {
            return { raw };
          }
        }
        return raw;
      }
      process.stderr.write(`[gl_play] readState: empty (attempt ${i + 1}/${retries})\n`);
    } catch (e) {
      process.stderr.write(`[gl_play] readState error (attempt ${i + 1}/${retries}): ${e?.message || e}\n`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

// Decode a base64+RLP-prefixed value (Studio's wrapping for the @write
// function's return) into a UTF-8 string. The first byte after base64 decode
// is an RLP type tag we can skip. If the input doesn't look base64, return it
// as-is.
function decodeReturnRaw(raw) {
  if (raw == null) return null;
  if (typeof raw !== "string") return raw;
  // Try base64 first.
  try {
    const buf = Buffer.from(raw, "base64");
    if (buf.length > 0) {
      // Heuristic: skip a leading non-printable type tag (one byte) if present.
      const start = buf[0] < 0x20 ? 1 : 0;
      const text = buf.slice(start).toString("utf8");
      if (text && /[\x20-\x7e\s]/.test(text)) return text;
    }
  } catch {}
  return raw;
}

// Walk an object/array tree and yield every leaf string we encounter, along
// with a path. Used to brute-force find the field that carries the JSON
// return value, since different SDK versions name it differently.
function* walkStrings(node, path = []) {
  if (node == null) return;
  if (typeof node === "string") {
    yield { path: path.join("."), value: node };
    return;
  }
  if (typeof node !== "object") return;
  for (const k of Object.keys(node)) {
    yield* walkStrings(node[k], [...path, k]);
  }
}

function tryParseStateString(s) {
  if (typeof s !== "string") return null;
  // Direct JSON?
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(s.slice(start, end + 1));
      if (obj && typeof obj === "object" && (obj.status || obj.current || obj.game_id)) {
        return obj;
      }
    } catch {}
  }
  // Base64-then-JSON?
  try {
    const buf = Buffer.from(s, "base64");
    if (buf.length > 0) {
      const skip = buf[0] < 0x20 ? 1 : 0;
      const text = buf.slice(skip).toString("utf8");
      const ts = text.indexOf("{");
      const te = text.lastIndexOf("}");
      if (ts >= 0 && te > ts) {
        const obj = JSON.parse(text.slice(ts, te + 1));
        if (obj && typeof obj === "object" && (obj.status || obj.current || obj.game_id)) {
          return obj;
        }
      }
    }
  } catch {}
  return null;
}

// Convert any of the shapes that GenLayer uses for the encoded return value
// into a Uint8Array.
function toBytes(x) {
  if (x == null) return null;
  if (x instanceof Uint8Array) return x;
  if (Array.isArray(x)) return Uint8Array.from(x);
  if (typeof x === "string") {
    try { return Uint8Array.from(Buffer.from(x, "base64")); } catch {}
  }
  return null;
}

// Recursively turn whatever calldata.decode returned (which can include
// Maps, Uint8Arrays, BigInts, etc.) into plain JSON-serialisable JS values.
function plainify(v) {
  if (v == null) return v;
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Uint8Array) return Buffer.from(v).toString("utf8");
  if (v instanceof Map) {
    const out = {};
    for (const [k, vv] of v.entries()) out[String(k)] = plainify(vv);
    return out;
  }
  if (Array.isArray(v)) return v.map(plainify);
  if (typeof v === "object") {
    const out = {};
    for (const k of Object.keys(v)) out[k] = plainify(v[k]);
    return out;
  }
  return v;
}

function extractReturnFromReceipt(receipt) {
  const lr = receipt?.consensus_data?.leader_receipt?.[0];
  if (!lr) return null;
  if (lr.execution_result && lr.execution_result !== "SUCCESS") return null;

  // Studio's leader receipt carries the function return at `result`:
  //   result: { status: "return", raw: <base64>, payload: { raw: <bytes>, ... } }
  // The bytes are GenLayer-calldata-encoded; decode them via the SDK.
  const candidates = [
    lr.result?.payload?.raw,
    lr.result?.raw, // includes a one-byte status prefix; strip it.
    lr.result,
  ];
  for (const c of candidates) {
    let bytes = toBytes(c);
    if (!bytes) continue;
    // `result.raw` has a leading status byte (0x00 = return, 0x01 = error).
    // `payload.raw` does not. Try both with and without the prefix.
    for (const offset of [0, 1]) {
      if (offset >= bytes.length) continue;
      const slice = bytes.subarray(offset);
      try {
        const decoded = calldata.decode(slice);
        const obj = plainify(decoded);
        if (obj && typeof obj === "object") {
          process.stderr.write(`[gl_play] decoded return via calldata.decode (offset ${offset})\n`);
          return obj;
        }
      } catch {}
    }
  }

  process.stderr.write(
    `[gl_play] could not decode return; leader_receipt.result keys: ${Object.keys(lr.result || {}).join(",")}\n`,
  );
  return null;
}

// Continuously poll getTransaction until the leader publishes its receipt
// (which happens at COMMITTING) or we run out of budget. Studio LLM rounds
// take 5–30s; the default budget here is 75s, leaving headroom for the
// 90s global timeout.
async function pollLeaderReceipt(txHash, { intervalMs = 1500, maxMs = 75_000 } = {}) {
  const deadline = Date.now() + maxMs;
  let last = null;
  let lastStatus = null;
  while (Date.now() < deadline) {
    try {
      const tx = await client.getTransaction({ hash: txHash });
      last = tx;
      if (tx?.statusName && tx.statusName !== lastStatus) {
        lastStatus = tx.statusName;
        process.stderr.write(`[gl_play] tx status: ${lastStatus}\n`);
      }
      const lr = tx?.consensus_data?.leader_receipt?.[0];
      if (lr) {
        process.stderr.write(`[gl_play] got leader_receipt (status=${tx.statusName})\n`);
        return tx;
      }
    } catch (e) {
      process.stderr.write(`[gl_play] getTransaction err: ${e?.message || e}\n`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (last) {
    process.stderr.write(
      `[gl_play] poll timed out; last tx status=${last?.statusName} keys=${Object.keys(last).join(",")}\n`,
    );
  }
  return last;
}

async function runWrite(functionName, args) {
  const txHash = await client.writeContract({
    address: ADDR,
    functionName,
    args,
  });
  process.stderr.write(`[gl_play] ${functionName} tx=${txHash}\n`);
  // No need to wait for ACCEPTED — the leader receipt is published at
  // COMMITTING and already contains the function's return value.
  const receipt = await pollLeaderReceipt(txHash);
  return { txHash, receipt };
}

async function callView(functionName, args = []) {
  return await client.readContract({
    address: ADDR,
    functionName,
    args,
    transactionHashVariant: "latest-nonfinal",
  });
}

try {
  if (cmd === "ping") {
    // Diagnostic: confirm the deployed contract is reachable and that its
    // view methods return real data. If this errors or returns nothing,
    // the deploy itself is broken (constructor reverted, etc.).
    let pong = null;
    let pingErr = null;
    try { pong = await callView("ping"); }
    catch (e) { pingErr = String(e?.message || e); }
    let stateRaw = null;
    let stateErr = null;
    try { stateRaw = await callView("get_state", ["__nope__"]); }
    catch (e) { stateErr = String(e?.message || e); }
    process.stdout.write(JSON.stringify({
      ok: true,
      address: ADDR,
      network: NETWORK,
      ping: pong,
      ping_error: pingErr,
      state_for_missing_id: stateRaw,
      state_error: stateErr,
    }));
    process.exit(0);
  }
  if (cmd === "state") {
    const [gameId] = rest;
    if (!gameId) fail("usage: state <game_id>");
    const state = await readState(gameId);
    process.stdout.write(JSON.stringify({ ok: true, state }));
  } else if (cmd === "guess") {
    // Submit the full Q&A transcript and get the consensus final guess.
    // Args: <game_id> <category> <history_json>
    const [gameId, category, historyJson] = rest;
    if (!gameId || !category || historyJson == null) {
      fail("usage: guess <game_id> <category> <history_json>");
    }
    const { txHash, receipt } = await runWrite("final_guess", [
      gameId,
      category,
      historyJson,
    ]);
    let state = extractReturnFromReceipt(receipt);
    if (!state) state = await readState(gameId);
    process.stdout.write(JSON.stringify({ ok: true, tx_hash: txHash, state }));
  } else if (cmd === "confirm") {
    const [gameId, correctRaw] = rest;
    if (!gameId || correctRaw === undefined) fail("usage: confirm <game_id> <true|false>");
    const correct = String(correctRaw).toLowerCase() === "true";
    const { txHash, receipt } = await runWrite("confirm_guess", [gameId, correct]);
    let state = extractReturnFromReceipt(receipt);
    if (!state) state = await readState(gameId);
    process.stdout.write(JSON.stringify({ ok: true, tx_hash: txHash, state }));
  } else {
    fail(`unknown command "${cmd}". use one of: ping, guess, confirm, state`);
  }
} catch (e) {
  fail(`unexpected error: ${e?.message || e}`, 1);
}

process.exit(0);
