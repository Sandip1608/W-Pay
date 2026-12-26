import { Asset, Networks } from "@stellar/stellar-sdk";

export type NetworkName = "mainnet" | "testnet" | "custom";

export const networkName = (passphrase: string): NetworkName =>
  passphrase === Networks.PUBLIC ? "mainnet" : passphrase === Networks.TESTNET ? "testnet" : "custom";

/** Where a transaction hash can be looked up. A custom network has no public explorer. */
export const explorerTxBase = (passphrase: string): string => {
  const name = networkName(passphrase);
  return name === "mainnet" ? "https://stellar.expert/explorer/public/tx/" : "https://stellar.expert/explorer/testnet/tx/";
};

// Circle's USDC issuers.
const USDC_ISSUER: Record<Exclude<NetworkName, "custom">, string> = {
  mainnet: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  testnet: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
};

/** The Stellar Asset Contract of native XLM on a network. It differs per network. */
export const nativeAssetContract = (passphrase: string): string => Asset.native().contractId(passphrase);

/** The Stellar Asset Contract of Circle's USDC, where we know the issuer. */
export const usdcAssetContract = (passphrase: string): string | undefined => {
  const name = networkName(passphrase);
  return name === "custom" ? undefined : new Asset("USDC", USDC_ISSUER[name]).contractId(passphrase);
};
