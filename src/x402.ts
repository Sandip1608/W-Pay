import { Keypair, Networks } from "@stellar/stellar-sdk";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import { type Config, log } from "./config";
import { toStroops, withSigner } from "./stellar";

/**
 * x402 (version 2, scheme "exact" on Stellar) for the pay-per-request resource, so that any
 * standard x402 client can pay it without knowing anything about W-Pay.
 *
 * In this scheme the client signs only the authorisation for a token `transfer`; the server
 * (acting as its own facilitator) checks it, wraps it in a transaction it pays the fee for, and
 * submits it. Verification and settlement are done by the reference implementation from
 * `@x402/stellar`, not re-implemented here.
 *
 * The payment goes to the treasury's base C... address, not to a W... address: the reference
 * client refuses destinations that are not G..., C... or M.... Nothing is lost by that, because
 * here the payment arrives inside the very request it pays for.
 */

export const PAYMENT_REQUIRED_HEADER = "PAYMENT-REQUIRED";
export const PAYMENT_SIGNATURE_HEADER = "PAYMENT-SIGNATURE";
export const PAYMENT_RESPONSE_HEADER = "PAYMENT-RESPONSE";
const X402_VERSION = 2;

type Caip2 = `${string}:${string}`;
const NETWORK_IDS: Record<string, Caip2> = { [Networks.TESTNET]: "stellar:testnet", [Networks.PUBLIC]: "stellar:pubnet" };

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64");

export class X402Error extends Error {
  constructor(
    /** 400 for a payload that cannot be read, 402 for one that does not pay. */
    public readonly status: 400 | 402,
    public readonly reason: string,
    message: string,
    public readonly payer?: string,
  ) {
    super(message);
    this.name = "X402Error";
  }
}

export const createX402 = (config: Config) => {
  const secret = config.TREASURY_ADMIN_SECRET ?? config.DEMO_PAYER_SECRET;
  const network = NETWORK_IDS[config.STELLAR_NETWORK_PASSPHRASE];
  if (!network) return undefined;

  // Without an operator key the challenge is still published, but payments cannot be settled here.
  const facilitator = secret ? Keypair.fromSecret(secret).publicKey() : undefined;
  const scheme = secret
    ? new ExactStellarScheme([createEd25519Signer(secret, network)], { rpcConfig: { url: config.STELLAR_RPC_URL } })
    : undefined;

  const option = (asset: string, price: string): PaymentRequirements => ({
    scheme: "exact",
    network,
    amount: toStroops(price).toString(),
    asset,
    payTo: config.TREASURY_CONTRACT_ID,
    maxTimeoutSeconds: 60,
    extra: { areFeesSponsored: true },
  });
  // USDC first: it is the asset standard x402 clients are willing to spend without extra settings.
  const accepts: PaymentRequirements[] = [
    ...(config.USDC_CONTRACT_ID ? [option(config.USDC_CONTRACT_ID, config.X402_PRICE_USDC)] : []),
    option(config.DEMO_ASSET_CONTRACT_ID, config.PAYWALL_PRICE),
  ];

  const required = (url: string, error?: string): PaymentRequired => ({
    x402Version: X402_VERSION,
    ...(error ? { error } : {}),
    resource: { url, description: "W-Pay pay-per-request demo resource", mimeType: "application/json" },
    accepts,
  });

  const decode = (header: string): { payload: PaymentPayload; requirements: PaymentRequirements } => {
    let payload: Partial<PaymentPayload>;
    try {
      payload = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Partial<PaymentPayload>;
    } catch {
      throw new X402Error(400, "invalid_payload", `${PAYMENT_SIGNATURE_HEADER} is not base64-encoded JSON`);
    }
    if (payload.x402Version !== X402_VERSION) throw new X402Error(400, "invalid_x402_version", "only x402 version 2 is supported");
    const a = payload.accepted;
    if (!a || typeof payload.payload !== "object" || payload.payload === null) {
      throw new X402Error(400, "invalid_payload", "payment payload is missing `accepted` or `payload`");
    }
    // The client must be paying one of the options this resource offered, not terms of its own.
    if (a.scheme !== "exact" || a.network !== network) throw new X402Error(402, "invalid_network", "scheme or network does not match");
    const requirements = accepts.find((r) => r.asset === a.asset && r.payTo === a.payTo && r.amount === a.amount);
    if (!requirements) {
      throw new X402Error(402, "invalid_payment_requirements", "asset, payTo or amount does not match what this resource requires");
    }
    return { payload: payload as PaymentPayload, requirements };
  };

  return {
    network,
    facilitator,
    accepts,
    /** Value of the PAYMENT-REQUIRED header for a 402. */
    requiredHeader: (url: string, error?: string): string => encode(required(url, error)),
    responseHeader: (response: SettleResponse): string => encode(response),
    /**
     * Checks and settles the payment carried by a PAYMENT-SIGNATURE header. Resolves only when
     * the transfer is on the ledger; otherwise throws an X402Error and nothing was charged.
     */
    settle: async (header: string): Promise<SettleResponse & { asset: string; amount: string }> => {
      const { payload, requirements } = decode(header);
      if (!scheme || !facilitator) throw new X402Error(402, "unexpected_settle_error", "this server has no key to settle payments with");
      const verdict = await scheme.verify(payload, requirements);
      if (!verdict.isValid) {
        throw new X402Error(
          402,
          verdict.invalidReason ?? "invalid_payload",
          verdict.invalidMessage ?? "payment could not be verified",
          verdict.payer,
        );
      }
      // Settlement uses the operator's sequence number: take a turn behind its other transactions.
      const result = await withSigner(facilitator, () => scheme.settle(payload, requirements));
      if (!result.success) {
        throw new X402Error(
          402,
          result.errorReason ?? "unexpected_settle_error",
          result.errorMessage ?? "payment could not be settled",
          result.payer,
        );
      }
      log("info", "x402 payment settled", {
        payer: result.payer,
        txHash: result.transaction,
        asset: requirements.asset,
        amount: requirements.amount,
      });
      return { ...result, asset: requirements.asset, amount: requirements.amount };
    },
  };
};

export type X402 = NonNullable<ReturnType<typeof createX402>>;
