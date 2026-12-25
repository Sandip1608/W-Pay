/**
 * A paying agent that uses a prepaid tab instead of paying for every request on-chain:
 *
 *   1. POST /api/tabs                 -> its own W... address and an access token
 *   2. pay that address once          -> one SAC transfer signed by the agent's key
 *   3. GET the resource N times       -> each answered at once and debited from the tab
 *   4. POST /api/tabs/:id/close       -> the unspent balance comes back on-chain
 *
 *   tsx scripts/agent-tab.ts [baseUrl=http://127.0.0.1:3000] [requests=5] [topUp=0.3]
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
const requests = Number(process.argv[3] ?? 5);
const topUp = process.argv[4] ?? "0.3";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Tab {
  id: string;
  token?: string;
  payTo: string;
  assetContractId: string;
  asset: string;
  pricePerRequest: string;
  balance: string;
  spent: string;
  requests: number;
  refund: { status: string; amount: string; to: string; txHash: string | null; explorerUrl: string | null } | null;
}
const json = async <T>(res: Response): Promise<T> => {
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
};

const wallet = Keypair.fromSecret(secret).publicKey();
console.log(`agent wallet ${wallet}`);
console.log("▸ opening a tab");
const opened = await json<Tab>(
  await fetch(`${base}/api/tabs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refundAddress: wallet }),
  }),
);
const auth = { authorization: `Tab ${opened.token}` };
decodeWAddress(opened.payTo); // check the address is well formed before sending money to it
console.log(`   tab ${opened.id}: ${opened.pricePerRequest} ${opened.asset} per request, pay to ${opened.payTo}`);

console.log(`▸ funding it once with ${topUp} ${opened.asset}`);
const tx = await submitSacTransfer({
  rpcUrl: config.STELLAR_RPC_URL,
  networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
  payerSecret: secret,
  assetContractId: opened.assetContractId,
  toWAddress: opened.payTo,
  stroops: toStroops(topUp),
});
console.log(`   tx ${tx.txHash} (ledger ${tx.ledger})`);
const state = async (): Promise<Tab> => json<Tab>(await fetch(`${base}/api/tabs/${opened.id}`, { headers: auth }));
for (let i = 0; i < 60 && (await state()).balance === "0"; i++) await sleep(1000);
console.log(`   balance ${(await state()).balance} ${opened.asset}`);

console.log(`▸ ${requests} requests, no transaction for any of them`);
const timings: number[] = [];
for (let i = 1; i <= requests; i++) {
  const started = performance.now();
  const res = await fetch(`${base}/api/paywall/premium`, { headers: auth });
  const ms = performance.now() - started;
  timings.push(ms);
  const body = (await res.json()) as { paidWith?: { balanceLeft: string }; message?: string };
  if (res.status !== 200) throw new Error(`request ${i} failed with ${res.status}: ${body.message}`);
  console.log(`   #${i}  200 in ${ms.toFixed(1)} ms   balance left ${body.paidWith?.balanceLeft}`);
}
console.log(`   median ${timings.sort((a, b) => a - b)[Math.floor(timings.length / 2)]?.toFixed(1)} ms per paid request`);

console.log("▸ closing the tab");
let closed = await json<Tab>(await fetch(`${base}/api/tabs/${opened.id}/close`, { method: "POST", headers: auth }));
for (let i = 0; i < 60 && closed.refund && closed.refund.status === "PENDING"; i++) {
  await sleep(1000);
  closed = await state();
}
console.log(`   spent ${closed.spent} ${opened.asset} on ${closed.requests} requests`);
if (closed.refund)
  console.log(
    `   refund ${closed.refund.amount} ${opened.asset} -> ${closed.refund.to}: ${closed.refund.status} ${closed.refund.txHash ?? ""}`,
  );
else console.log("   nothing left to refund");
if (closed.refund && closed.refund.status !== "SENT") process.exitCode = 1;
