// Deploy the Genie Intelligent Contract to a GenLayer network (StudioNet by
// default). Prints the deployed contract address on the last line of stdout.
//
//   node scripts/gl_deploy.mjs
//
// Env vars:
//   GENLAYER_PRIVATE_KEY   hex private key for a funded account (required)
//   GENLAYER_NETWORK       studionet | testnetBradbury | testnetAsimov | localnet
//                          (default: studionet)
//   GENIE_MAX_ROUNDS       constructor arg, default 20

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "dotenv/config";

import { createClient, createAccount } from "genlayer-js";
import * as chains from "genlayer-js/chains";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const NETWORK = (process.env.GENLAYER_NETWORK || "studionet").trim();
const PK = process.env.GENLAYER_PRIVATE_KEY;
const MAX_ROUNDS = Number(process.env.GENIE_MAX_ROUNDS || 20);

if (!PK || !PK.startsWith("0x") || PK.length !== 66) {
  console.error("ERROR: GENLAYER_PRIVATE_KEY must be a 0x-prefixed 32-byte hex string.");
  process.exit(1);
}

const chain = chains[NETWORK];
if (!chain) {
  console.error(
    `ERROR: unknown GENLAYER_NETWORK="${NETWORK}". ` +
      `Expected one of: ${Object.keys(chains).join(", ")}`,
  );
  process.exit(1);
}

const account = createAccount(PK);
const client = createClient({ chain, account });

const contractPath = path.resolve(__dirname, "..", "contracts", "genie.py");
if (!fs.existsSync(contractPath)) {
  console.error(`ERROR: contract source not found at ${contractPath}`);
  process.exit(1);
}
const code = fs.readFileSync(contractPath, "utf8");

console.error(`[gl_deploy] network=${NETWORK} deployer=${account.address}`);
console.error(`[gl_deploy] contract=${contractPath} (${code.length} bytes)`);

// Probe build takes no constructor args. (Original LLM-backed version had
// `max_rounds: u256`; restore once basic flow is verified.)
const txHash = await client.deployContract({
  code,
  args: [],
});
console.error(`[gl_deploy] tx hash: ${txHash}`);

// Wait for ACCEPTED — that's when the new contract becomes reachable.
const receipt = await client.waitForTransactionReceipt({
  hash: txHash,
  status: "ACCEPTED",
  interval: 1500,
  retries: 60,
});

// Dump a trimmed receipt so we can see exactly which field carries the
// address. Different SDK / Studio versions have used several names.
console.error("[gl_deploy] receipt keys:", Object.keys(receipt || {}).join(","));
console.error(
  "[gl_deploy] receipt (first 2KB):\n" +
    JSON.stringify(receipt, null, 2).slice(0, 2000),
);

// On Studio, the deploy receipt carries the new contract address at
// `data.contract_address`. `to_address` / `recipient` *also* hold it, but
// using data.contract_address keeps us in sync with the rest of the SDK.
const address =
  receipt?.data?.contract_address ||
  receipt?.to_address ||
  receipt?.recipient ||
  null;

if (!address) {
  console.error("[gl_deploy] ERROR: could not extract contract address from receipt.");
  process.exit(2);
}

// Detect deploy-time GenVM errors (constructor revert, missing magic header,
// etc.). If the leader receipt says ERROR, the contract code is *not* live
// at the address even though Studio committed the tx envelope.
const leaderReceipt = receipt?.consensus_data?.leader_receipt?.[0];
if (leaderReceipt?.execution_result === "ERROR") {
  console.error("[gl_deploy] DEPLOY FAILED on chain (leader execution_result=ERROR).");
  console.error("[gl_deploy] genvm_result:", JSON.stringify(leaderReceipt.genvm_result, null, 2));
  console.error("[gl_deploy] error fields:", {
    error: leaderReceipt.error,
    error_code: leaderReceipt?.genvm_result?.error_code,
    error_description: leaderReceipt?.genvm_result?.error_description,
    stderr: leaderReceipt?.genvm_result?.stderr,
  });
  process.exit(3);
}

// Sanity-check: ask the network if there's actually contract code at the
// address. If not, the deploy didn't really land yet — wait for FINALIZED
// once and try again.
async function hasCode(addr) {
  try {
    await client.getContractCode(addr);
    return true;
  } catch (e) {
    return false;
  }
}

if (!(await hasCode(address))) {
  console.error(`[gl_deploy] address ${address} has no code yet, waiting for FINALIZED...`);
  try {
    await client.waitForTransactionReceipt({
      hash: txHash,
      status: "FINALIZED",
      interval: 2000,
      retries: 60,
    });
  } catch (e) {
    console.error(`[gl_deploy] wait(FINALIZED) -> ${e?.message || e}`);
  }
  if (!(await hasCode(address))) {
    console.error(`[gl_deploy] WARN: still no code at ${address}. ` +
      "The deploy tx may have errored — check it on Studio.");
  }
}

console.error("[gl_deploy] deployed OK");
console.log(address);
