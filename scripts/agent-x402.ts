/**
 * Pays the pay-per-request endpoint with the OFFICIAL x402 client (`@x402/fetch` + `@x402/stellar`),
 * which knows nothing about W-Pay. It reads the PAYMENT-REQUIRED header of the 402, signs the
 * authorisation for the transfer, and repeats the request with PAYMENT-SIGNATURE; the server
 * settles the payment and answers 200 in that same request.
 *
 *   tsx scripts/agent-x402.ts [baseUrl=http://127.0.0.1:3000]
 *
 * AGENT_SECRET (S...) is the paying wallet and needs USDC. Without it a throwaway testnet account is
 * created, funded by friendbot and given a little testnet USDC. It must not be the server's own key: a facilitator may not pay itself.
 */
import { Asset, BASE_FEE, Keypair, Operation, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { loadConfig } from "../src/config";

const config = loadConfig();
const base = (process.argv[2] ?? `http://127.0.0.1:${config.PORT}`).replace(/\/$/, "");
const url = `${base}/api/paywall/premium`;

let secret = process.env.AGENT_SECRET;
if (!secret) {
  const fresh = Keypair.random();
  console.log(`▸ no AGENT_SECRET: funding a throwaway testnet wallet ${fresh.publicKey()}`);
  const funded = await fetch(`https://friendbot.stellar.org/?addr=${fresh.publicKey()}`);
  if (!funded.ok) throw new Error(`friendbot refused (${funded.status})`);
  // Standard x402 clients pay USDC: add the trustline and swap a little XLM for it on the testnet DEX.
  const usdc = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
  const server = new rpc.Server(config.STELLAR_RPC_URL, { timeout: 20_000 });
  const tx = new TransactionBuilder(await server.getAccount(fresh.publicKey()), {
    fee: (Number(BASE_FEE) * 10).toString(),
    networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
  })
    .addOperation(Operation.changeTrust({ asset: usdc }))
    .addOperation(
      Operation.pathPaymentStrictSend({
        sendAsset: Asset.native(),
        sendAmount: "5",
        destination: fresh.publicKey(),
        destAsset: usdc,
        destMin: "0.05",
      }),
    )
    .setTimeout(60)
    .build();
  tx.sign(fresh);
  const sent = await server.sendTransaction(tx);
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`could not get testnet USDC (tx ${sent.hash}: ${done.status})`);
  console.log("   swapped 5 XLM for testnet USDC");
  secret = fresh.secret();
}
console.log(`agent wallet ${Keypair.fromSecret(secret).publicKey()}`);

console.log(`▸ GET ${url}   (plain request, no payment)`);
const plain = await fetch(url);
console.log(`   ${plain.status}, PAYMENT-REQUIRED header ${plain.headers.has("payment-required") ? "present" : "MISSING"}`);

const client = new x402Client().register(
  "stellar:*",
  new ExactStellarScheme(createEd25519Signer(secret, "stellar:testnet"), { url: config.STELLAR_RPC_URL }),
);
const payingFetch = wrapFetchWithPayment(fetch, client);

console.log("▸ GET again through the x402 client");
const started = Date.now();
const res = await payingFetch(url);
const body = (await res.json()) as { paidWith?: { txHash: string; from: string; amount: string; asset: string }; message?: string };
if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${JSON.stringify(body)}`);
const receipt = res.headers.get("payment-response");
if (!receipt) throw new Error("200 without a PAYMENT-RESPONSE header");
const settled = decodePaymentResponseHeader(receipt);
console.log(`   200 in ${((Date.now() - started) / 1000).toFixed(1)} s`);
console.log(`   paid ${body.paidWith?.amount} ${body.paidWith?.asset} from ${settled.payer}`);
console.log(`   settlement tx ${settled.transaction} on ${settled.network}`);
if (!settled.success || settled.transaction !== body.paidWith?.txHash) process.exitCode = 1;
