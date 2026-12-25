import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  StrKey,
  TransactionBuilder,
  hash,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";

export const UINT64_MAX = (1n << 64n) - 1n;
/** Stellar Asset Contracts always use 7 decimals. */
export const SAC_DECIMALS = 7;

export class StellarError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "StellarError";
  }
}

/* ───────────────────────── CAP-84 W... addresses ───────────────────────── */

/** W... = strkey(version byte "W", 32-byte contract id ‖ 8-byte big-endian uint64 id). */
export const encodeWAddress = (contractId: string, muxedId: bigint): string => {
  if (!StrKey.isValidContract(contractId)) {
    throw new StellarError("INVALID_CONTRACT_ID", "base address must be a valid C... contract strkey");
  }
  if (muxedId < 0n || muxedId > UINT64_MAX) {
    throw new StellarError("INVALID_MUXED_ID", "muxed id must fit in an unsigned 64-bit integer");
  }
  const raw = Buffer.alloc(40);
  Buffer.from(StrKey.decodeContract(contractId)).copy(raw, 0);
  raw.writeBigUInt64BE(muxedId, 32);
  return StrKey.encodeMuxedContract(raw);
};

/**
 * Strict decode: the SDK's SEP-23 validator checks version byte, length, CRC16 and
 * canonical base32 padding bits. We never branch on the leading "W" character alone.
 */
export const decodeWAddress = (wAddress: string): { contractId: string; muxedId: bigint } => {
  if (!StrKey.isValidMuxedContract(wAddress)) {
    throw new StellarError("INVALID_W_ADDRESS", "not a valid CAP-84 muxed contract (W...) strkey");
  }
  const raw = Buffer.from(StrKey.decodeMuxedContract(wAddress));
  return { contractId: StrKey.encodeContract(raw.subarray(0, 32)), muxedId: raw.readBigUInt64BE(32) };
};

export const isValidWAddress = (wAddress: string): boolean => StrKey.isValidMuxedContract(wAddress);

/* ───────────────────────── amounts ───────────────────────── */

/** "12.5" -> 125000000n. Rejects negatives, exponents and more than 7 decimals. */
export const toStroops = (amount: string): bigint => {
  const m = /^(\d{1,20})(?:\.(\d{1,7}))?$/.exec(amount.trim());
  if (!m) throw new StellarError("INVALID_AMOUNT", "amount must be a positive decimal with at most 7 decimal places");
  return BigInt(m[1] ?? "0") * 10n ** BigInt(SAC_DECIMALS) + BigInt((m[2] ?? "").padEnd(SAC_DECIMALS, "0"));
};

export const fromStroops = (stroops: bigint | string): string => {
  const v = BigInt(stroops);
  const abs = v < 0n ? -v : v;
  const base = 10n ** BigInt(SAC_DECIMALS);
  const frac = (abs % base).toString().padStart(SAC_DECIMALS, "0").replace(/0+$/, "");
  return `${v < 0n ? "-" : ""}${abs / base}${frac ? `.${frac}` : ""}`;
};

/* ───────────────────────── treasury address derivation ───────────────────────── */

/**
 * Contract id that `deployer` would get when deploying with `salt` (the standard
 * HashIDPreimage{ENVELOPE_TYPE_CONTRACT_ID}). Deriving it up front lets the demo use a
 * real, claimable C... address as treasury without deploying any contract.
 */
export const deriveContractId = (deployer: string, salt: Uint8Array, networkPassphrase: string): string => {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(networkPassphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({ address: new Address(deployer).toScAddress(), salt }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXdr()));
};

/* ───────────────────────── testnet payer ───────────────────────── */

export interface TransferParams {
  rpcUrl: string;
  networkPassphrase: string;
  payerSecret: string;
  assetContractId: string;
  /** CAP-84 destination. Only ever passed as the `to` MuxedAddress argument. */
  toWAddress: string;
  stroops: bigint;
}

export interface TransferResult {
  txHash: string;
  ledger: number;
  from: string;
}

// One payer key = one sequence number: serialize submissions so concurrent clicks cannot collide.
let payerQueue: Promise<unknown> = Promise.resolve();

/**
 * Submits SAC `transfer(from: Address, to: MuxedAddress, amount: i128)`.
 *
 * CAP-84 rules enforced here:
 *  - the W... address appears ONLY as the `to` argument;
 *  - the tx source, the `from` argument and the auth signer are all the payer's plain G... account.
 */
export const submitSacTransfer = (p: TransferParams): Promise<TransferResult> => {
  const run = async (): Promise<TransferResult> => {
    if (!isValidWAddress(p.toWAddress)) {
      throw new StellarError("INVALID_W_ADDRESS", "destination must be a valid W... muxed contract address");
    }
    if (p.stroops <= 0n) throw new StellarError("INVALID_AMOUNT", "transfer amount must be positive");

    const payer = Keypair.fromSecret(p.payerSecret);
    const from = payer.publicKey(); // G... — never a muxed address
    const server = new rpc.Server(p.rpcUrl, { timeout: 20_000 });

    const account = await server.getAccount(from).catch((err: unknown) => {
      throw new StellarError("PAYER_NOT_FOUND", `demo payer ${from} not found on network (fund it via friendbot)`, String(err));
    });

    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: p.networkPassphrase })
      .addOperation(
        new Contract(p.assetContractId).call(
          "transfer",
          new Address(from).toScVal(),
          new Address(p.toWAddress).toScVal(), // ScAddress::MuxedContract
          nativeToScVal(p.stroops, { type: "i128" }),
        ),
      )
      .setTimeout(60)
      .build();

    const prepared = await server.prepareTransaction(tx).catch((err: unknown) => {
      throw new StellarError("SIMULATION_FAILED", "transfer simulation failed (insufficient balance or unsupported asset?)", String(err));
    });
    prepared.sign(payer);

    const sent = await server.sendTransaction(prepared);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
      throw new StellarError("SUBMIT_FAILED", `RPC rejected the transaction (${sent.status})`, { hash: sent.hash });
    }
    const result = await server.pollTransaction(sent.hash, { attempts: 30 });
    if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new StellarError("TX_FAILED", `transaction ${sent.hash} finished with status ${result.status}`, { hash: sent.hash });
    }
    return { txHash: sent.hash, ledger: result.ledger, from };
  };

  const next = payerQueue.then(run, run);
  payerQueue = next.catch(() => undefined);
  return next;
};
