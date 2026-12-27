/**
 * Is the treasury on the network running the code in this repository? Builds nothing itself:
 *
 *   (cd contracts/treasury && stellar contract build)   # stellar-cli 28.0.0, Rust from rust-toolchain.toml
 *   npm run verify:wasm
 *
 * It hashes the Wasm file the build produced and compares it with the code hash of the treasury
 * named in the README, read from Stellar's public RPC. No key is needed. The build is
 * reproducible: the same sources, compiler and CLI give the same bytes in any directory.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readWasmHash } from "../src/lab";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM = path.join(root, "contracts/treasury/target/wasm32v1-none/release/w_pay_treasury.wasm");
const rpcUrl = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";

const treasury =
  process.argv[2] ?? /Treasury contract \| \[`(C[A-Z2-7]{55})`\]/.exec(fs.readFileSync(path.join(root, "README.md"), "utf8"))?.[1];
if (!treasury) throw new Error("no treasury address given and none found in README.md");
if (!fs.existsSync(WASM)) {
  console.error(`✗ ${path.relative(root, WASM)} does not exist: build it first with (cd contracts/treasury && stellar contract build)`);
  process.exit(1);
}

const built = crypto.createHash("sha256").update(fs.readFileSync(WASM)).digest("hex");
const deployed = await readWasmHash({ rpcUrl, networkPassphrase: "" }, treasury);
console.log(`built from this repository: ${built}`);
console.log(`treasury ${treasury} runs: ${deployed}`);
if (built !== deployed) {
  console.error("✗ they differ: the treasury is not running this source (or it was built with another compiler or CLI version)");
  process.exit(1);
}
console.log("✓ the treasury on the network runs exactly this source");
