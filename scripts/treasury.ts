/**
 * Treasury contract ops against the configured network (testnet by default).
 *
 *   tsx scripts/treasury.ts deploy              upload wasm + deploy at TREASURY_CONTRACT_ID (idempotent)
 *   tsx scripts/treasury.ts upgrade             upload the built wasm and switch the deployed treasury to it (admin)
 *   tsx scripts/treasury.ts balance             pooled balance of DEMO_ASSET_CONTRACT_ID
 *   tsx scripts/treasury.ts withdraw <amount> [to]   move money NOT credited to any invoice (default: to the demo payer)
 *
 * The deployer and admin are the TREASURY_ADMIN_SECRET account (on testnet: DEMO_PAYER_SECRET). The deploy uses salt
 * sha256("w-pay-treasury-v2"), so the contract lands on the address `npm run setup` derived.
 * Build the wasm first: (cd contracts/treasury && stellar contract build)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Address,
  BASE_FEE,
  Contract,
  hash,
  Keypair,
  nativeToScVal,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config";
import { deriveContractId, fromStroops, toStroops } from "../src/stellar";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM = path.join(root, "contracts/treasury/target/wasm32v1-none/release/w_pay_treasury.wasm");
const SALT = hash(Buffer.from("w-pay-treasury-v2"));

const config = loadConfig();
const adminSecret = config.TREASURY_ADMIN_SECRET ?? config.DEMO_PAYER_SECRET;
if (!adminSecret) throw new Error("Set TREASURY_ADMIN_SECRET (or, on testnet, run `npm run setup` for a DEMO_PAYER_SECRET).");
const admin = Keypair.fromSecret(adminSecret);
const server = new rpc.Server(config.STELLAR_RPC_URL, { timeout: 20_000 });
const treasury = config.TREASURY_CONTRACT_ID;

const submit = async (op: xdr.Operation): Promise<rpc.Api.GetSuccessfulTransactionResponse> => {
  const account = await server.getAccount(admin.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE })
    .addOperation(op)
    .setTimeout(60)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(admin);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    throw new Error(`RPC rejected tx ${sent.hash} (${sent.status}): ${JSON.stringify(sent.errorResult ?? null)}`);
  }
  const result = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`tx ${sent.hash} finished with status ${result.status}`);
  }
  console.log(`   tx ${sent.hash} (ledger ${result.ledger})`);
  return result;
};

const isDeployed = async (): Promise<boolean> => {
  try {
    await server.getContractData(treasury, xdr.ScVal.scvLedgerKeyContractInstance());
    return true;
  } catch {
    return false;
  }
};

const view = async (method: string, ...args: xdr.ScVal[]): Promise<unknown> => {
  const account = await server.getAccount(admin.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE })
    .addOperation(new Contract(treasury).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) throw new Error(`${method} simulation failed: ${JSON.stringify(sim)}`);
  return scValToNative(sim.result.retval);
};

const balance = async (): Promise<bigint> =>
  BigInt((await view("balance", new Address(config.DEMO_ASSET_CONTRACT_ID).toScVal())) as bigint);

const [cmd, ...rest] = process.argv.slice(2);

if (cmd === "deploy") {
  const derived = deriveContractId(admin.publicKey(), SALT, config.STELLAR_NETWORK_PASSPHRASE);
  if (derived !== treasury) {
    throw new Error(`TREASURY_CONTRACT_ID ${treasury} is not the address this key + salt deploys to (${derived})`);
  }
  if (await isDeployed()) {
    console.log(`treasury already deployed at ${treasury}`);
  } else {
    const wasm = fs.readFileSync(WASM);
    console.log(`▸ upload wasm (${wasm.length} bytes, hash ${Buffer.from(hash(wasm)).toString("hex")})`);
    await submit(Operation.uploadContractWasm({ wasm }));
    console.log("▸ create contract");
    const res = await submit(
      Operation.createCustomContract({
        address: new Address(admin.publicKey()),
        wasmHash: hash(wasm),
        salt: SALT,
        constructorArgs: [new Address(admin.publicKey()).toScVal()],
      }),
    );
    const created = res.returnValue ? Address.fromScVal(res.returnValue).toString() : "(no return value)";
    if (created !== treasury) throw new Error(`deployed to ${created}, expected ${treasury}`);
    console.log(`✓ deployed at ${created} — matches the derived TREASURY_CONTRACT_ID`);
  }
  console.log(`   admin   ${String(await view("admin"))}`);
  console.log(`   balance ${fromStroops(await balance())}`);
} else if (cmd === "upgrade") {
  const wasm = fs.readFileSync(WASM);
  const wasmHash = hash(wasm);
  console.log(`▸ upload wasm (${wasm.length} bytes, hash ${Buffer.from(wasmHash).toString("hex")})`);
  await submit(Operation.uploadContractWasm({ wasm }));
  console.log(`▸ upgrade ${treasury}`);
  await submit(new Contract(treasury).call("upgrade", xdr.ScVal.scvBytes(Buffer.from(wasmHash))));
  const asset = new Address(config.DEMO_ASSET_CONTRACT_ID).toScVal();
  console.log(`✓ upgraded: operator ${String(await view("operator"))}`);
  console.log(
    `   balance ${fromStroops(await balance())}, credited to invoices ${fromStroops((await view("allocated", asset)) as bigint)}`,
  );
} else if (cmd === "balance") {
  const asset = new Address(config.DEMO_ASSET_CONTRACT_ID).toScVal();
  console.log(`${fromStroops(await balance())} (credited to invoices: ${fromStroops((await view("allocated", asset)) as bigint)})`);
} else if (cmd === "withdraw") {
  const amount = toStroops(rest[0] ?? "");
  const to = rest[1] ?? admin.publicKey();
  const before = await balance();
  console.log(`▸ withdraw ${fromStroops(amount)} -> ${to}`);
  await submit(
    new Contract(treasury).call(
      "withdraw",
      new Address(config.DEMO_ASSET_CONTRACT_ID).toScVal(),
      new Address(to).toScVal(),
      nativeToScVal(amount, { type: "i128" }),
    ),
  );
  const after = await balance();
  console.log(`✓ treasury balance ${fromStroops(before)} -> ${fromStroops(after)}`);
  if (before - after !== amount) throw new Error("balance delta does not equal the withdrawn amount");
} else {
  console.error("usage: tsx scripts/treasury.ts deploy | upgrade | balance | withdraw <amount> [to]");
  process.exit(1);
}
