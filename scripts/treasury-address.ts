/**
 * Prints the address the treasury contract will have for an admin account, before anything is
 * deployed, so it can be put in .env as TREASURY_CONTRACT_ID.
 *
 *   npm run treasury:address -- G...ADMIN            (testnet)
 *   npm run treasury:address -- G...ADMIN mainnet
 */
import { hash, Networks, StrKey } from "@stellar/stellar-sdk";
import { deriveContractId } from "../src/stellar";

const [admin, network = "testnet"] = process.argv.slice(2);
if (!admin || !StrKey.isValidEd25519PublicKey(admin) || !["testnet", "mainnet"].includes(network)) {
  console.error("usage: npm run treasury:address -- <G... admin account> [testnet|mainnet]");
  process.exit(1);
}
const passphrase = network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;
console.log(deriveContractId(admin, hash(Buffer.from(process.env.TREASURY_SALT ?? "w-pay-treasury-v2")), passphrase));
