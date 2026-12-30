import { Account, Address, BASE_FEE, nativeToScVal, Operation, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { NetworkParams } from "./stellar";

/**
 * Attempts to move a treasury's money in ways its contract must refuse, and reports what the
 * network answers. Nothing is sent: every attempt is a simulation on the public RPC, which runs the
 * deployed contract against the current ledger exactly as a real transaction would.
 *
 * An attempt is made in two passes, because a simulation does not check signatures by default:
 *
 *   1. recording mode: the contract's own rules decide. If they refuse, that is the answer.
 *   2. if the rules let it through, the call is simulated again with signatures enforced, carrying
 *      exactly the authorisations the first pass asked for and none of the signatures the caller
 *      does not have. The network then refuses it for the missing signature, or it does not.
 *
 * A call that survives both passes would have worked, and is reported as such.
 */

/** What the treasury contract's error numbers mean, in the words of `contracts/treasury/src/lib.rs`. */
export const CONTRACT_ERRORS: Record<number, string> = {
  1: "the amount is not valid",
  2: "the payout terms are not valid",
  3: "this invoice already has payout terms, and they cannot be changed",
  4: "the treasury holds no money that is not already credited to an invoice",
  5: "the contract has no record of this invoice",
  6: "that is more than the invoice still owes",
  7: "this address did not pay this invoice and is not one of its recipients",
  8: "the operator is still active, so only the operator pays out and refunds",
  9: "the waiting period is outside the allowed range",
  10: "no such note exists",
  11: "this deposit was already dealt with",
  12: "this treasury's rules (code, operator, watchtower, waiting period) change only with its guardian's post-quantum signature",
  13: "that is not this treasury's guardian key",
  14: "the watchtower has not noted this deposit as described: another invoice, sender, asset or amount, or no note at all",
  15: "these payout terms do not hash to this invoice's id, so this address cannot pay them",
};

export type Verdict =
  /** The contract's own rules refused the call, whoever signs it. */
  | { refused: true; by: "contract"; code: number | null; reason: string }
  /** The rules would allow it, but only with a signature the caller does not have. */
  | { refused: true; by: "signature"; needs: string[]; reason: string }
  | { refused: false; reason: string };

export interface SimOutcome {
  /** The RPC's error text when the simulation failed. */
  error?: string;
  /** Addresses, other than the caller, whose signature the call asked for. */
  needs?: string[];
}

/** Turns the two simulation passes into a verdict. `enforced` is only looked at when `recorded` passed. */
export const classify = (recorded: SimOutcome, enforced?: SimOutcome): Verdict => {
  if (recorded.error !== undefined) {
    const code = /Error\(Contract, #(\d+)\)/.exec(recorded.error)?.[1];
    if (code !== undefined) {
      const n = Number(code);
      return { refused: true, by: "contract", code: n, reason: CONTRACT_ERRORS[n] ?? `the contract refused it (error ${n})` };
    }
    return { refused: true, by: "contract", code: null, reason: firstLine(recorded.error) };
  }
  if (enforced?.error !== undefined) {
    const needs = recorded.needs ?? [];
    const who = needs.length > 0 ? needs.map(short).join(" and ") : "an account the caller does not control";
    return { refused: true, by: "signature", needs, reason: `it needs the signature of ${who}, which the caller does not have` };
  }
  return { refused: false, reason: "the network would have accepted this call" };
};

const firstLine = (text: string): string => (text.split("\n")[0] ?? text).slice(0, 200);
const short = (address: string): string => `${address.slice(0, 5)}…${address.slice(-4)}`;

/** The addresses, other than the transaction's own source, that an authorisation entry is for. */
const signersAskedFor = (auth: xdr.SorobanAuthorizationEntry[]): string[] => {
  const out: string[] = [];
  for (const entry of auth) {
    const credentials = entry.credentials;
    if (credentials.type === "sorobanCredentialsSourceAccount") continue;
    const inner = "addressV2" in credentials ? credentials.addressV2 : "address" in credentials ? credentials.address : undefined;
    if (inner) out.push(Address.fromScAddress(inner.address).toString());
  }
  return out;
};

/** Simulates `call` on `contractId` as if `source` had sent it, and says whether the network refuses it. */
export const attempt = async (
  net: NetworkParams,
  source: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[],
): Promise<Verdict> => {
  const server = new rpc.Server(net.rpcUrl, { timeout: 20_000, allowHttp: net.rpcUrl.startsWith("http://") });
  const build = (auth?: xdr.SorobanAuthorizationEntry[]) => {
    const operation = Operation.invokeContractFunction({ contract: contractId, function: method, args, ...(auth ? { auth } : {}) });
    // A simulation only reads the source's address, so no sequence number has to be looked up.
    return new TransactionBuilder(new Account(source, "0"), { fee: BASE_FEE, networkPassphrase: net.networkPassphrase })
      .addOperation(operation)
      .setTimeout(30)
      .build();
  };

  const first = await server.simulateTransaction(build());
  if (!rpc.Api.isSimulationSuccess(first)) return classify({ error: "error" in first ? first.error : "simulation failed" });
  const auth = first.result?.auth ?? [];
  const second = await server.simulateTransaction(build(auth), undefined, "enforce");
  return classify(
    { needs: signersAskedFor(auth) },
    rpc.Api.isSimulationSuccess(second) ? {} : { error: "error" in second ? second.error : "" },
  );
};

export interface AttackTarget {
  treasury: string;
  /** Invoice id that holds money in that treasury. */
  muxedId: string;
  token: string;
  /** Everything the invoice was paid, in stroops. */
  paid: bigint;
  operator: string;
  payer: string;
  merchant: string;
  /** A funded account that has nothing to do with the invoice. */
  thief: string;
  /** Any contract code that exists on the network, for the upgrade attempt. */
  wasmHash: string;
}

export interface Attack {
  key: string;
  /** Who is trying: a stranger with only their own key, or someone holding the operator's key. */
  who: "stranger" | "operator-key";
  title: string;
  /** The contract call, as it would be written. */
  call: string;
  source: string;
  method: string;
  args: xdr.ScVal[];
}

const address = (a: string): xdr.ScVal => new Address(a).toScVal();
const u64 = (v: string | bigint): xdr.ScVal => nativeToScVal(BigInt(v), { type: "u64" });
const i128 = (v: bigint): xdr.ScVal => nativeToScVal(v, { type: "i128" });

/** The thefts tried against one treasury. Each must be refused for the lab to be telling the truth. */
export const attacksOn = (t: AttackTarget): Attack[] => [
  {
    key: "make-operator",
    who: "stranger",
    title: "A stranger appoints themselves operator",
    call: "set_operator(thief)",
    source: t.thief,
    method: "set_operator",
    args: [address(t.thief)],
  },
  {
    key: "replace-code",
    who: "stranger",
    title: "A stranger replaces the contract's code",
    call: "upgrade(wasm_hash)",
    source: t.thief,
    method: "upgrade",
    args: [xdr.ScVal.scvBytes(Buffer.from(t.wasmHash, "hex"))],
  },
  {
    key: "make-watchtower",
    who: "stranger",
    title: "A stranger appoints themselves watchtower, to note deposits that never happened",
    call: "set_watchtower(thief)",
    source: t.thief,
    method: "set_watchtower",
    args: [address(t.thief)],
  },
  {
    key: "reclaim-as-payer",
    who: "stranger",
    title: "A stranger takes the payer's money back in the payer's name",
    call: "reclaim(invoice, payer), sent by the thief",
    source: t.thief,
    method: "reclaim",
    args: [u64(t.muxedId), address(t.payer)],
  },
  {
    key: "reclaim-as-self",
    who: "stranger",
    title: "A stranger claims to have paid the invoice",
    call: "reclaim(invoice, thief)",
    source: t.thief,
    method: "reclaim",
    args: [u64(t.muxedId), address(t.thief)],
  },
  {
    key: "collect-as-self",
    who: "stranger",
    title: "A stranger claims to be the merchant",
    call: "collect(invoice, thief)",
    source: t.thief,
    method: "collect",
    args: [u64(t.muxedId), address(t.thief)],
  },
  {
    key: "operator-refund",
    who: "operator-key",
    title: "A stolen operator key refunds the invoice to the thief",
    call: "refund(invoice, thief, everything)",
    source: t.operator,
    method: "refund",
    args: [u64(t.muxedId), address(t.thief), i128(t.paid)],
  },
  {
    key: "operator-withdraw",
    who: "operator-key",
    title: "A stolen operator key withdraws the invoice's money",
    call: "withdraw(token, thief, everything)",
    source: t.operator,
    method: "withdraw",
    args: [address(t.token), address(t.thief), i128(t.paid)],
  },
  {
    key: "operator-terms",
    who: "operator-key",
    title: "A stolen operator key rewrites who the invoice pays",
    call: "credit(invoice, token, [thief 100%], …)",
    source: t.operator,
    method: "credit",
    args: [
      u64(t.muxedId),
      address(t.token),
      xdr.ScVal.scvVec([xdr.ScVal.scvVec([address(t.thief), nativeToScVal(10_000, { type: "u32" })])]),
      address(t.thief),
      i128(1n),
      xdr.ScVal.scvBytes(Buffer.alloc(32, 7)),
      i128(0n),
      xdr.ScVal.scvBytes(Buffer.alloc(32, 9)),
    ],
  },
];

export interface AttackResult {
  key: string;
  who: Attack["who"];
  title: string;
  call: string;
  verdict: Verdict;
}

/** Runs every attack against the target, a few at a time, and reports each verdict. */
export const runAttacks = async (net: NetworkParams, target: AttackTarget): Promise<AttackResult[]> =>
  Promise.all(
    attacksOn(target).map(async (a) => ({
      key: a.key,
      who: a.who,
      title: a.title,
      call: a.call,
      verdict: await attempt(net, a.source, target.treasury, a.method, a.args),
    })),
  );
