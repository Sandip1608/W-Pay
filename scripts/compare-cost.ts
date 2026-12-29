/**
 * Prints what it costs on chain to tell N customers' payments apart: memos, an account each, or W-Pay.
 *
 *   npm run compare:cost                 # 10,000 customers, one deposit each
 *   npm run compare:cost -- 50000 12     # 50,000 customers, 12 deposits each
 *
 * The base reserve is read live from Horizon (HORIZON_URL, default: mainnet).
 */
import { breakEvenDeposits, compareCosts, MEASURED_FEES } from "../src/cost";
import { fromStroops } from "../src/stellar";

const customers = Number(process.argv[2] ?? 10_000);
const depositsPerCustomer = Number(process.argv[3] ?? 1);
const horizon = (process.env.HORIZON_URL ?? "https://horizon.stellar.org").replace(/\/$/, "");

const res = await fetch(`${horizon}/ledgers?order=desc&limit=1`);
if (!res.ok) throw new Error(`could not read the latest ledger from ${horizon} (${res.status})`);
const ledger = ((await res.json()) as { _embedded: { records: { base_reserve_in_stroops: number; sequence: number }[] } })._embedded
  .records[0];
if (!ledger) throw new Error("Horizon returned no ledger");
const baseReserve = BigInt(ledger.base_reserve_in_stroops);

const xlm = (stroops: bigint): string => `${Number(fromStroops(stroops)).toLocaleString("en-US", { maximumFractionDigits: 2 })} XLM`;

console.log(`${customers.toLocaleString("en-US")} customers, ${depositsPerCustomer} deposit(s) each`);
console.log(`base reserve ${fromStroops(baseReserve)} XLM (ledger ${ledger.sequence}, ${horizon})\n`);
for (const trustline of [false, true]) {
  console.log(trustline ? "Paying in USDC (a trustline per account):" : "Paying in XLM:");
  for (const row of compareCosts({ customers, depositsPerCustomer, baseReserve, trustline })) {
    console.log(
      `  ${row.approach.padEnd(36)} locked ${xlm(row.locked).padStart(14)}   spent ${xlm(row.spent).padStart(12)}   keys ${row.keysToGuard}`,
    );
  }
  console.log(`  W-Pay ties up less than an account until about ${breakEvenDeposits(baseReserve, trustline)} deposits per customer.\n`);
}
console.log(
  `W-Pay fees measured on testnet: the watchtower's note ${fromStroops(MEASURED_FEES.depositNote)} per deposit, recording a first deposit ${fromStroops(MEASURED_FEES.firstDepositRecord)}, later deposits ${fromStroops(MEASURED_FEES.repeatDepositRecord)}, payout ${fromStroops(MEASURED_FEES.payout)} XLM.`,
);
