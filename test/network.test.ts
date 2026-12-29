import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config";
import { explorerTxBase, nativeAssetContract, networkName, usdcAssetContract } from "../src/network";
import { createApp } from "../src/server";

process.env.LOG_SILENT = "1";
delete process.env.TREASURY_ADMIN_SECRET;
// A local .env may run the watchtower inside the server; tests never do.
delete process.env.WATCHTOWER_SECRET;
delete process.env.WATCHTOWER_IN_PROCESS;
delete process.env.DEMO_PAYER_SECRET;
delete process.env.USDC_CONTRACT_ID;
delete process.env.DEMO_ASSET_CONTRACT_ID;
delete process.env.SIGNUP_TOKEN;

const TREASURY = StrKey.encodeContract(crypto.randomBytes(32));
const MAINNET = {
  TREASURY_CONTRACT_ID: TREASURY,
  DB_PATH: ":memory:",
  STELLAR_NETWORK_PASSPHRASE: Networks.PUBLIC,
  STELLAR_RPC_URL: "https://rpc.example.com",
  WEBHOOK_SECRET: "a-real-secret",
  SIGNUP_TOKEN: "invite-only",
};

test("networks are told apart by passphrase, and explorer links follow", () => {
  assert.deepEqual(
    [networkName(Networks.PUBLIC), networkName(Networks.TESTNET), networkName("Standalone Network ; February 2017")],
    ["mainnet", "testnet", "custom"],
  );
  assert.equal(explorerTxBase(Networks.PUBLIC), "https://stellar.expert/explorer/public/tx/");
  assert.equal(explorerTxBase(Networks.TESTNET), "https://stellar.expert/explorer/testnet/tx/");
});

test("asset contracts default to the configured network's XLM and Circle USDC", () => {
  // The testnet values this project has always used.
  assert.equal(nativeAssetContract(Networks.TESTNET), "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC");
  assert.equal(usdcAssetContract(Networks.TESTNET), "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
  const testnet = loadConfig({ TREASURY_CONTRACT_ID: TREASURY });
  assert.equal(testnet.DEMO_ASSET_CONTRACT_ID, nativeAssetContract(Networks.TESTNET));
  assert.equal(testnet.USDC_CONTRACT_ID, usdcAssetContract(Networks.TESTNET));

  const mainnet = loadConfig(MAINNET);
  assert.equal(mainnet.DEMO_ASSET_CONTRACT_ID, "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA");
  assert.equal(mainnet.USDC_CONTRACT_ID, "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75");
  assert.notEqual(mainnet.DEMO_ASSET_CONTRACT_ID, testnet.DEMO_ASSET_CONTRACT_ID);

  // An explicit value wins; an empty USDC id switches USDC off.
  const custom = StrKey.encodeContract(crypto.randomBytes(32));
  assert.equal(loadConfig({ TREASURY_CONTRACT_ID: TREASURY, DEMO_ASSET_CONTRACT_ID: custom }).DEMO_ASSET_CONTRACT_ID, custom);
  assert.equal(loadConfig({ TREASURY_CONTRACT_ID: TREASURY, USDC_CONTRACT_ID: "" }).USDC_CONTRACT_ID, undefined);
});

test("the service refuses to start on mainnet with demo settings", () => {
  assert.doesNotThrow(() => loadConfig(MAINNET));
  const refused = (overrides: Record<string, string>, what: RegExp) => assert.throws(() => loadConfig({ ...MAINNET, ...overrides }), what);
  refused({ DEMO_PAYER_SECRET: Keypair.random().secret() }, /DEMO_PAYER_SECRET/);
  refused({ WEBHOOK_SECRET: "dev-secret" }, /WEBHOOK_SECRET/);
  refused({ SIGNUP_TOKEN: "" }, /SIGNUP_TOKEN/);
  refused({ STELLAR_RPC_URL: "https://soroban-testnet.stellar.org" }, /testnet RPC/);
  // The second attester must not live next to the first where real money is involved.
  refused({ WATCHTOWER_IN_PROCESS: "true", WATCHTOWER_SECRET: Keypair.random().secret() }, /WATCHTOWER_IN_PROCESS/);
  // The same settings are fine on testnet.
  assert.doesNotThrow(() => loadConfig({ TREASURY_CONTRACT_ID: TREASURY, DEMO_PAYER_SECRET: Keypair.random().secret() }));
});

test("on mainnet: signup needs the token, there is no test wallet, links point at the public explorer", async () => {
  const server = createApp(loadConfig(MAINNET));
  const http = await new Promise<ReturnType<typeof server.app.listen>>((r) => {
    const s = server.app.listen(0, "127.0.0.1", () => r(s));
  });
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const signup = (token?: string) =>
    fetch(`${base}/api/merchants`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { "x-signup-token": token } : {}) },
      body: JSON.stringify({ name: "Shop", payoutAddress: Keypair.random().publicKey() }),
    });
  try {
    assert.equal((await signup()).status, 403);
    assert.equal((await signup("wrong-token")).status, 403);
    const ok = await signup("invite-only");
    assert.equal(ok.status, 201);
    const { apiKey } = (await ok.json()) as { apiKey: string };

    const cfg = (await (await fetch(`${base}/api/config`)).json()) as Record<string, unknown>;
    assert.deepEqual(
      [cfg.networkName, cfg.demoPayer, cfg.signupOpen, cfg.explorerTxBase],
      ["mainnet", null, false, "https://stellar.expert/explorer/public/tx/"],
    );

    const created = await fetch(`${base}/api/invoices`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ orderRef: "o1", asset: "USDC", expectedAmount: "5" }),
    });
    const invoice = (await created.json()) as { id: string; assetContractId: string };
    assert.equal(invoice.assetContractId, "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75");
    const pub = (await (await fetch(`${base}/api/public/invoices/${invoice.id}`)).json()) as Record<string, unknown>;
    assert.deepEqual([pub.network, pub.testPayAvailable], ["mainnet", false]);
    assert.equal((await fetch(`${base}/api/invoices/${invoice.id}/pay-test`, { method: "POST" })).status, 503);
  } finally {
    await new Promise<void>((r) => http.close(() => r()));
    server.db.close();
  }
});
