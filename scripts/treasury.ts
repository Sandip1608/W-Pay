/**
 * Treasury contract ops against the configured network (testnet by default).
 *
 *   tsx scripts/treasury.ts deploy              upload wasm + deploy at TREASURY_CONTRACT_ID (idempotent)
 *   tsx scripts/treasury.ts upgrade             upload the built wasm and switch the deployed treasury to it (admin,
 *                                               and the guardian too once one is set)
 *   tsx scripts/treasury.ts guardian            whether code changes need a post-quantum signature, and whose
 *   tsx scripts/treasury.ts guardian-new        make a guardian seed (keep it offline; it is printed once)
 *   tsx scripts/treasury.ts set-guardian        put every rule change behind the TREASURY_GUARDIAN_SEED key (admin, once)
 *   tsx scripts/treasury.ts rotate-guardian <new seed>   replace the guardian, signed by the current one (admin)
 *   tsx scripts/treasury.ts balance             pooled balance of DEMO_ASSET_CONTRACT_ID
 *   tsx scripts/treasury.ts heartbeat           record that the operator is alive
 *   tsx scripts/treasury.ts reclaim-after <s>   seconds of operator silence after which payers may reclaim (admin,
 *                                               and the guardian once one is set)
 *   tsx scripts/treasury.ts watchtower <G...>   appoint the key that notes deposits the operator has not recorded (admin,
 *                                               and the guardian once one is set)
 *   tsx scripts/treasury.ts operator <G...>     hand day-to-day operation to another key (admin, and the guardian once set)
 *   tsx scripts/treasury.ts solvency            what the treasury holds of each asset next to what it owes
 *   tsx scripts/treasury.ts safety              when the operator was last seen and when payers could reclaim
 *   tsx scripts/treasury.ts withdraw <amount> [to]   move money NOT credited to any invoice (default: to the demo payer)
 *
 * The deployer and admin are the TREASURY_ADMIN_SECRET account (on testnet: DEMO_PAYER_SECRET). The deploy uses salt
 * sha256("w-pay-treasury-v2"), so the contract lands on the address `npm run setup` derived.
 * Build the wasm first: (cd contracts/treasury && stellar contract build)
 *
 * The guardian is an ML-DSA-65 key (src/guardian.ts). Its seed is read from TREASURY_GUARDIAN_SEED only by the
 * commands that sign with it; the server never needs it and should never be given it.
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
  StrKey,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config";
import {
  APPROVE_GUARDIAN,
  APPROVE_OPERATOR,
  APPROVE_RECLAIM_AFTER,
  APPROVE_UPGRADE,
  APPROVE_WATCHTOWER,
  addressSubject,
  guardianKey,
  guardianKeyHash,
  guardianMessage,
  guardianSign,
  newGuardianSeed,
  periodSubject,
} from "../src/guardian";
import { deriveContractId, fromStroops, toStroops } from "../src/stellar";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM = path.join(root, "contracts/treasury/target/wasm32v1-none/release/w_pay_treasury.wasm");
// TREASURY_SALT deploys a second, separate treasury from the same key (used to try changes out).
const SALT = hash(Buffer.from(process.env.TREASURY_SALT ?? "w-pay-treasury-v2"));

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

const bytes = (b: Buffer): xdr.ScVal => xdr.ScVal.scvBytes(b);

/** SHA-256 of the guardian's key as the contract holds it, or null if code changes need only the admin. */
const guardianOnChain = async (): Promise<Buffer | null> => {
  const stored = (await view("guardian")) as Uint8Array | null | undefined;
  return stored ? Buffer.from(stored) : null;
};

const guardianSeed = (): string => {
  const seed = process.env.TREASURY_GUARDIAN_SEED;
  if (!seed) throw new Error("Set TREASURY_GUARDIAN_SEED to the guardian's seed (make one with `treasury.ts guardian-new`).");
  return seed;
};

/**
 * The guardian's approval of the next `action` on `subject`. The bytes are built here, from the network and the
 * treasury's address, and then compared with what the contract says it expects, so the guardian never signs
 * something it was merely handed.
 */
const approve = async (seed: string, action: number, subject: Buffer): Promise<{ key: Buffer; signature: Buffer }> => {
  const key = guardianKey(seed);
  const expected = await guardianOnChain();
  if (!expected?.equals(guardianKeyHash(key))) throw new Error("TREASURY_GUARDIAN_SEED is not this treasury's guardian");
  const nonce = BigInt((await view("guardian_nonce")) as bigint);
  const message = guardianMessage(config.STELLAR_NETWORK_PASSPHRASE, treasury, nonce, action, subject);
  const asked = Buffer.from((await view("guardian_message", nativeToScVal(action, { type: "u32" }), bytes(subject))) as Uint8Array);
  if (!asked.equals(message)) throw new Error("the contract expects different bytes than the ones built here; not signing");
  console.log(`   guardian signs approval no. ${nonce} (ML-DSA-65, ${message.length} bytes)`);
  return { key, signature: guardianSign(seed, message) };
};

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
  // A treasury that predates the guardian has no such function, and then only the admin signs.
  const guarded = await guardianOnChain().catch(() => null);
  if (guarded) {
    console.log(`▸ upgrade ${treasury}, signed by the admin and the guardian`);
    const { key, signature } = await approve(guardianSeed(), APPROVE_UPGRADE, Buffer.from(wasmHash));
    await submit(new Contract(treasury).call("upgrade_signed", bytes(Buffer.from(wasmHash)), bytes(key), bytes(signature)));
  } else {
    console.log(`▸ upgrade ${treasury}`);
    await submit(new Contract(treasury).call("upgrade", bytes(Buffer.from(wasmHash))));
  }
  const asset = new Address(config.DEMO_ASSET_CONTRACT_ID).toScVal();
  console.log(`✓ upgraded: operator ${String(await view("operator"))}`);
  console.log(
    `   balance ${fromStroops(await balance())}, credited to invoices ${fromStroops((await view("allocated", asset)) as bigint)}`,
  );
} else if (cmd === "guardian") {
  const stored = await guardianOnChain();
  if (!stored) {
    console.log("no guardian: the admin key alone can replace the contract's code");
  } else {
    console.log(
      `guardian set: code, operator, watchtower and waiting-period changes need an ML-DSA-65 signature from the key with SHA-256 ${stored.toString("hex")}`,
    );
    console.log(`approvals given so far: ${String(await view("guardian_nonce"))}`);
  }
} else if (cmd === "guardian-new") {
  const seed = newGuardianSeed();
  console.log(`TREASURY_GUARDIAN_SEED=${seed}`);
  console.log(`public key SHA-256: ${guardianKeyHash(guardianKey(seed)).toString("hex")}`);
  console.log("Keep the seed offline. Whoever holds it, together with the admin key, can change the contract's rules;");
  console.log("if it is lost after `set-guardian`, the code, the operator, the watchtower and the waiting period are fixed for good.");
} else if (cmd === "set-guardian") {
  const key = guardianKey(guardianSeed());
  console.log(`▸ set guardian ${guardianKeyHash(key).toString("hex")} on ${treasury}`);
  await submit(new Contract(treasury).call("set_guardian", bytes(key)));
  console.log(`✓ guardian = ${(await guardianOnChain())?.toString("hex")}`);
} else if (cmd === "rotate-guardian") {
  const next = guardianKey(rest[0] ?? "");
  console.log(`▸ replace the guardian with ${guardianKeyHash(next).toString("hex")}`);
  const { key, signature } = await approve(guardianSeed(), APPROVE_GUARDIAN, guardianKeyHash(next));
  await submit(new Contract(treasury).call("rotate_guardian", bytes(key), bytes(signature), bytes(next)));
  console.log(`✓ guardian = ${(await guardianOnChain())?.toString("hex")}`);
} else if (cmd === "heartbeat") {
  console.log("▸ heartbeat");
  await submit(new Contract(treasury).call("heartbeat"));
  console.log(`✓ operator last seen ${new Date(Number(await view("last_seen")) * 1000).toISOString()}`);
} else if (cmd === "reclaim-after") {
  const seconds = Number(rest[0]);
  if (!Number.isInteger(seconds)) throw new Error("usage: treasury.ts reclaim-after <seconds>");
  console.log(`▸ payers may reclaim after ${seconds} s of operator silence`);
  const period = nativeToScVal(BigInt(seconds), { type: "u64" });
  if (await guardianOnChain()) {
    const { key, signature } = await approve(guardianSeed(), APPROVE_RECLAIM_AFTER, periodSubject(BigInt(seconds)));
    await submit(new Contract(treasury).call("set_reclaim_after_signed", period, bytes(key), bytes(signature)));
  } else {
    await submit(new Contract(treasury).call("set_reclaim_after", period));
  }
  console.log(`✓ reclaim_after = ${String(await view("reclaim_after"))} s`);
} else if (cmd === "watchtower") {
  const address = rest[0];
  if (!address || !StrKey.isValidEd25519PublicKey(address))
    throw new Error("usage: treasury.ts watchtower <G... address of the watchtower's key>");
  console.log(`▸ appoint watchtower ${address}`);
  if (await guardianOnChain()) {
    const { key, signature } = await approve(guardianSeed(), APPROVE_WATCHTOWER, addressSubject(address));
    await submit(new Contract(treasury).call("set_watchtower_signed", new Address(address).toScVal(), bytes(key), bytes(signature)));
  } else {
    await submit(new Contract(treasury).call("set_watchtower", new Address(address).toScVal()));
  }
  console.log(`✓ watchtower = ${String(await view("watchtower"))}`);
} else if (cmd === "operator") {
  const address = rest[0];
  if (!address || !StrKey.isValidEd25519PublicKey(address)) throw new Error("usage: treasury.ts operator <G... address>");
  console.log(`▸ appoint operator ${address}`);
  if (await guardianOnChain()) {
    const { key, signature } = await approve(guardianSeed(), APPROVE_OPERATOR, addressSubject(address));
    await submit(new Contract(treasury).call("set_operator_signed", new Address(address).toScVal(), bytes(key), bytes(signature)));
  } else {
    await submit(new Contract(treasury).call("set_operator", new Address(address).toScVal()));
  }
  console.log(`✓ operator = ${String(await view("operator"))}`);
} else if (cmd === "solvency") {
  for (const [name, id] of [
    ["XLM", config.DEMO_ASSET_CONTRACT_ID],
    ["USDC", config.USDC_CONTRACT_ID],
  ] as const) {
    if (!id) continue;
    const s = (await view("solvency", new Address(id).toScVal())) as { held: bigint; allocated: bigint; pending: bigint };
    const spare = s.held - s.allocated - s.pending;
    console.log(
      `${name}: holds ${fromStroops(s.held)}, owes invoices ${fromStroops(s.allocated)}, owes noted senders ${fromStroops(s.pending)} -> ${spare >= 0n ? `solvent, ${fromStroops(spare)} spare` : `SHORT by ${fromStroops(-spare)}`}`,
    );
  }
} else if (cmd === "safety") {
  console.log(`watchtower: ${String((await view("watchtower")) ?? "none appointed")}`);
  const lastSeen = Number(await view("last_seen"));
  const after = Number(await view("reclaim_after"));
  console.log(`operator last seen: ${lastSeen ? new Date(lastSeen * 1000).toISOString() : "never recorded"}`);
  console.log(
    `payers may reclaim after ${after} s of silence${lastSeen ? ` (from ${new Date((lastSeen + after) * 1000).toISOString()})` : ""}`,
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
  console.error(
    "usage: tsx scripts/treasury.ts deploy | upgrade | guardian | guardian-new | set-guardian | rotate-guardian <seed> | balance | withdraw <amount> [to] | heartbeat | reclaim-after <seconds> | watchtower <G...> | operator <G...> | solvency | safety",
  );
  process.exit(1);
}
