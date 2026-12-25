/**
 * A minimal paying agent for the pay-per-request endpoint. It holds its own key and talks to the
 * server only over HTTP, the way a third-party script or AI agent would:
 *
 *   1. GET the resource              -> 402 with a one-time W... address and a price
 *   2. pay that address on-chain     -> SAC transfer signed by the agent's key
 *   3. GET again naming the invoice  -> 200 with the data
 *
 *   tsx scripts/agent-402.ts [baseUrl=http://127.0.0.1:3000]
 *
 * AGENT_SECRET (S...) is the agent's wallet; it falls back to DEMO_PAYER_SECRET.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config";
import { decodeWAddress, submitSacTransfer, toStroops } from "../src/stellar";

const config = loadConfig();
const secret = process.env.AGENT_SECRET ?? config.DEMO_PAYER_SECRET;
if (!secret) throw new Error("set AGENT_SECRET (or DEMO_PAYER_SECRET) to a funded testnet key");
const base = (process.argv[2] ?? `http://127.0.0.1:${config.PORT}`).replace(/\/$/, "");
const url = `${base}/api/paywall/premium`;

interface Challenge {
  code: string;
  message: string;
  details: {
    invoiceId: string;
    amount: string;
    asset: string;
    assetContractId: string;
    payTo: string;
    retry: { header: string; value: string };
  };
}

console.log(`agent wallet ${Keypair.fromSecret(secret).publicKey()}`);
console.log(`▸ GET ${url}`);
const first = await fetch(url);
if (first.status !== 402) throw new Error(`expected 402, got ${first.status}: ${await first.text()}`);
const { details } = (await first.json()) as Challenge;
console.log(`   402 Payment Required: ${details.amount} ${details.asset} to ${details.payTo}`);

// An agent should check what it is about to pay: a well-formed W... address and a price it accepts.
decodeWAddress(details.payTo);
const maxPrice = toStroops(process.env.AGENT_MAX_PRICE ?? "1");
if (toStroops(details.amount) > maxPrice) throw new Error(`price ${details.amount} is above this agent's limit`);

console.log("▸ paying on-chain");
const tx = await submitSacTransfer({
  rpcUrl: config.STELLAR_RPC_URL,
  networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
  payerSecret: secret,
  assetContractId: details.assetContractId,
  toWAddress: details.payTo,
  stroops: toStroops(details.amount),
});
console.log(`   tx ${tx.txHash} (ledger ${tx.ledger})`);

console.log(`▸ GET again with ${details.retry.header}`);
const started = Date.now();
for (let i = 0; i < 40; i++) {
  const res = await fetch(url, { headers: { [details.retry.header]: details.retry.value } });
  if (res.status === 402) {
    await new Promise((r) => setTimeout(r, 1500));
    continue;
  }
  const body = await res.text();
  if (!res.ok) throw new Error(`unexpected ${res.status}: ${body}`);
  console.log(`   200 after ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log(body);
  const reuse = await fetch(url, { headers: { [details.retry.header]: details.retry.value } });
  console.log(`▸ reusing the same payment -> ${reuse.status} (one payment buys one response)`);
  if (reuse.status !== 409) throw new Error("a spent payment was accepted twice");
  process.exit(0);
}
throw new Error("payment was not recognised within 60 s");
