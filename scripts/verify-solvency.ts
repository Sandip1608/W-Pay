/**
 * Is the treasury solvent, and is every liability accounted for? Needs no key and no W-Pay server:
 *
 *   npm run verify:solvency                 # the treasury named in the README, on testnet
 *   npm run verify:solvency -- C...         # any treasury
 *
 * It reads from a public Soroban RPC: the treasury's own totals (`solvency`), every invoice the
 * contract's `credited` events name, each read back from contract storage, and who can change the
 * rules. It exits 1 if the treasury holds less than it owes, or if the invoices it found do not add
 * up to the total the contract keeps.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Networks } from "@stellar/stellar-sdk";
import { nativeAssetContract, usdcAssetContract } from "../src/network";
import { proveSolvency, rpcSolvencyReader, tryRuleChangesAsAdmin } from "../src/solvency";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const rpcUrl = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const networkPassphrase = process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET;
const treasury =
  process.argv[2] ?? /Treasury contract \| \[`(C[A-Z2-7]{55})`\]/.exec(fs.readFileSync(path.join(root, "README.md"), "utf8"))?.[1];
if (!treasury) throw new Error("no treasury address given and none found in README.md");

const usdc = usdcAssetContract(networkPassphrase);
const assets = [{ code: "XLM", contract: nativeAssetContract(networkPassphrase) }, ...(usdc ? [{ code: "USDC", contract: usdc }] : [])];

console.log(`Treasury ${treasury}, read from ${rpcUrl}\n`);
const r = await proveSolvency(rpcSolvencyReader({ rpcUrl, networkPassphrase, treasury }), { treasury, assets });

let failed = false;
for (const a of r.assets) {
  console.log(`${a.asset}`);
  console.log(`  held                         ${a.held}`);
  console.log(`  owed to invoices             ${a.allocated}`);
  console.log(`  owed to noted senders        ${a.pending ?? "(not tracked by this code)"}`);
  console.log(`  owed to nobody               ${a.spare}`);
  console.log(`  ${a.solvent ? "✓ solvent" : "✗ SHORT"}`);
  console.log(
    `  ${a.reconciled ? "✓" : "✗"} ${a.invoiceCount} invoices read from storage hold ${a.invoicesHold}; the contract's total is ${a.allocated}`,
  );
  if (!a.solvent || !a.reconciled) failed = true;
}
const g = r.governance;
console.log(`\nInvoices found from the contract's events since ${r.eventsSearchedFrom ?? "?"}: ${r.invoiceIdsFromChain}`);
console.log(`Operator ${g.operator}, watchtower ${g.watchtower ?? "none"}, admin ${g.admin}`);
console.log(
  g.guardian
    ? `Post-quantum guardian (ML-DSA-65) ${g.guardian}: must co-sign changes to the ${g.guardianGuards.join(", ")}`
    : "No post-quantum guardian: the admin key alone can change the rules",
);
if (g.admin) {
  console.log("\nRule changes the admin key alone attempts (simulated with its signature assumed; nothing is sent):");
  for (const t of await tryRuleChangesAsAdmin({ rpcUrl, networkPassphrase, treasury, admin: g.admin, token: assets[0]?.contract ?? "" })) {
    const refused = t.refusedWith !== null;
    console.log(`  ${refused ? "✓ refused" : "✗ WOULD GO THROUGH"}  ${t.call}${refused ? ` (contract error #${t.refusedWith})` : ""}`);
    if (g.guardian && !refused) failed = true;
  }
}
if (!allReconciled(r.assets)) {
  console.log(
    "\nIf invoices are missing, the RPC's event window may no longer reach the treasury's first credit; the hosted check adds the server's own ids (/api/public/solvency).",
  );
}
process.exit(failed ? 1 : 0);

function allReconciled(list: { reconciled: boolean }[]): boolean {
  return list.every((a) => a.reconciled);
}
