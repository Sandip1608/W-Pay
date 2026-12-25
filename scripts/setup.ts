/**
 * Idempotent bootstrap for `npm run demo`: writes a working .env when values are missing.
 *  - DEMO_PAYER_SECRET: fresh testnet keypair funded by friendbot (10,000 test XLM)
 *  - TREASURY_CONTRACT_ID: the C... address the demo payer would deploy to with salt
 *    sha256("w-pay-treasury-v2") — a real, claimable contract address; nothing is deployed.
 * Existing values in .env are never overwritten.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, StrKey, hash } from "@stellar/stellar-sdk";
import { deriveContractId } from "../src/stellar";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const envPath = path.join(root, ".env");
const FRIENDBOT = "https://friendbot.stellar.org";
const TESTNET = "Test SDF Network ; September 2015";

if (!fs.existsSync(envPath)) fs.copyFileSync(path.join(root, ".env.example"), envPath);
let env = fs.readFileSync(envPath, "utf8");

const get = (key: string): string => new RegExp(`^${key}=(.*)$`, "m").exec(env)?.[1]?.trim() ?? "";
const set = (key: string, value: string): void => {
  const re = new RegExp(`^${key}=.*$`, "m");
  env = re.test(env) ? env.replace(re, `${key}=${value}`) : `${env.trimEnd()}\n${key}=${value}\n`;
};

const passphrase = get("STELLAR_NETWORK_PASSPHRASE") || TESTNET;
let secret = get("DEMO_PAYER_SECRET");

if (!secret) {
  if (passphrase !== TESTNET) {
    console.error("[setup] DEMO_PAYER_SECRET is empty and the network is not testnet: refusing to auto-create a payer.");
    process.exit(1);
  }
  const kp = Keypair.random();
  console.log(`[setup] funding demo payer ${kp.publicKey()} via friendbot…`);
  const res = await fetch(`${FRIENDBOT}/?addr=${kp.publicKey()}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    console.error(`[setup] friendbot failed (HTTP ${res.status}). Fund a testnet key yourself and set DEMO_PAYER_SECRET in .env.`);
    process.exit(1);
  }
  secret = kp.secret();
  set("DEMO_PAYER_SECRET", secret);
  console.log("[setup] demo payer funded (testnet-only key, saved to .env)");
}

if (!StrKey.isValidContract(get("TREASURY_CONTRACT_ID"))) {
  const deployer = Keypair.fromSecret(secret).publicKey();
  const treasury = deriveContractId(deployer, hash(Buffer.from("w-pay-treasury-v2")), passphrase);
  set("TREASURY_CONTRACT_ID", treasury);
  console.log(`[setup] treasury contract address: ${treasury}`);
}

fs.writeFileSync(envPath, env, { mode: 0o600 });
console.log("[setup] .env ready");
