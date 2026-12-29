/**
 * Runs the watchtower (src/watchtower.ts): a small program with its own key, kept apart from the
 * W-Pay server and ideally run by someone else. It notes in the treasury contract what every
 * incoming token transfer says, and the contract accepts the server's record of a deposit only if
 * it matches. It needs no database and no access to the server: only the public RPC.
 *
 *   WATCHTOWER_SECRET=S... TREASURY_CONTRACT_ID=C... npm run watchtower
 *
 * The admin appoints the key first: `npx tsx scripts/treasury.ts watchtower <G...>`.
 * Optional: WATCHTOWER_GRACE_SECONDS (default 0: note at once), WATCHTOWER_POLL_SECONDS (default 5),
 * WATCHTOWER_ONCE=1 (one pass over recent ledgers, then exit), WATCHTOWER_FOR_SECONDS (watch this long,
 * then exit: for a scheduled job such as .github/workflows/watchtower.yml), WATCHTOWER_BACK_LEDGERS (how far back
 * the first pass looks; default 1000), WATCHTOWER_TOKENS (comma-separated token contracts to watch;
 * default: native XLM and Circle's USDC on the network).
 */
import "dotenv/config";
import { Networks } from "@stellar/stellar-sdk";
import { nativeAssetContract, usdcAssetContract } from "../src/network";
import { createWatchtower } from "../src/watchtower";

const watchtowerSecret = process.env.WATCHTOWER_SECRET;
const treasuryContractId = process.env.TREASURY_CONTRACT_ID;
if (!watchtowerSecret || !treasuryContractId) {
  console.error("usage: WATCHTOWER_SECRET=S... TREASURY_CONTRACT_ID=C... npm run watchtower");
  process.exit(1);
}
const networkPassphrase = process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET;
const usdc = usdcAssetContract(networkPassphrase);
const tokens = process.env.WATCHTOWER_TOKENS?.split(",")
  .map((t) => t.trim())
  .filter(Boolean) ?? [nativeAssetContract(networkPassphrase), ...(usdc ? [usdc] : [])];
const say = (msg: string): void => console.log(`${new Date().toISOString()} ${msg}`);

const watchtower = createWatchtower({
  rpcUrl: process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org",
  networkPassphrase,
  treasuryContractId,
  watchtowerSecret,
  tokens,
  graceMs: Number(process.env.WATCHTOWER_GRACE_SECONDS ?? 0) * 1000,
  backLedgers: Number(process.env.WATCHTOWER_BACK_LEDGERS ?? 1000),
  say,
});

const appointed = await watchtower.appointed();
if (!appointed.ok) {
  console.error(
    `✗ ${watchtower.publicKey} is not this treasury's watchtower (it has: ${appointed.current ?? "none"}). The admin appoints it with: npx tsx scripts/treasury.ts watchtower ${watchtower.publicKey}`,
  );
  process.exit(1);
}
say(`watchtower ${watchtower.publicKey} watching treasury ${treasuryContractId} for transfers of ${tokens.join(", ")}`);

if (process.env.WATCHTOWER_ONCE === "1") {
  try {
    await watchtower.pass();
  } catch (err) {
    say(`pass failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
} else {
  watchtower.start(Number(process.env.WATCHTOWER_POLL_SECONDS ?? 5) * 1000);
  const forSeconds = Number(process.env.WATCHTOWER_FOR_SECONDS ?? 0);
  if (forSeconds > 0) {
    // A scheduled run: watch for a while, finish the pass in progress, and exit cleanly.
    setTimeout(() => {
      void watchtower.stop().then(() => {
        say(`watched for ${forSeconds} s, stopping`);
        process.exit(0);
      });
    }, forSeconds * 1000);
  } else {
    // The timer does not keep the process alive by itself.
    setInterval(() => undefined, 60_000);
  }
}
