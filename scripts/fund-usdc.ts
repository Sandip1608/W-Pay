/**
 * Gives the demo payer testnet USDC so USDC invoices can be paid from the dashboard:
 * adds the USDC trustline, then swaps XLM for USDC on the testnet DEX.
 *
 *   tsx scripts/fund-usdc.ts [xlmToSwap=20]
 */
import { Asset, BASE_FEE, Keypair, Operation, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config";

const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"; // Circle's testnet issuer
const config = loadConfig();
if (!config.DEMO_PAYER_SECRET) throw new Error("DEMO_PAYER_SECRET is not set. Run `npm run setup` first.");
const usdc = new Asset("USDC", USDC_ISSUER);
if (usdc.contractId(config.STELLAR_NETWORK_PASSPHRASE) !== config.USDC_CONTRACT_ID) {
  throw new Error("USDC_CONTRACT_ID is not Circle's testnet USDC on this network: fund the payer yourself.");
}
const payer = Keypair.fromSecret(config.DEMO_PAYER_SECRET);
const server = new rpc.Server(config.STELLAR_RPC_URL, { timeout: 20_000 });
const xlm = process.argv[2] ?? "20";

const account = await server.getAccount(payer.publicKey());
const tx = new TransactionBuilder(account, {
  fee: (Number(BASE_FEE) * 10).toString(),
  networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
})
  .addOperation(Operation.changeTrust({ asset: usdc }))
  .addOperation(
    Operation.pathPaymentStrictSend({
      sendAsset: Asset.native(),
      sendAmount: xlm,
      destination: payer.publicKey(),
      destAsset: usdc,
      destMin: "0.0000001",
    }),
  )
  .setTimeout(60)
  .build();
tx.sign(payer);
const sent = await server.sendTransaction(tx);
if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER")
  throw new Error(`rejected (${sent.status}): ${JSON.stringify(sent.errorResult ?? null)}`);
const result = await server.pollTransaction(sent.hash, { attempts: 30 });
if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS)
  throw new Error(`tx ${sent.hash} finished with status ${result.status} (no XLM/USDC liquidity on the testnet DEX?)`);
console.log(`swapped ${xlm} XLM for USDC in tx ${sent.hash}`);
const balances = (await (await fetch(`https://horizon-testnet.stellar.org/accounts/${payer.publicKey()}`)).json()) as {
  balances?: { asset_code?: string; balance: string }[];
};
console.log(`USDC balance: ${balances.balances?.find((b) => b.asset_code === "USDC")?.balance ?? "unknown"}`);
