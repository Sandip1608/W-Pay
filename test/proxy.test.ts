import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { loadConfig } from "../src/config";
import { createApp } from "../src/server";

process.env.LOG_SILENT = "1";
delete process.env.TREASURY_ADMIN_SECRET;
// A local .env may run the watchtower inside the server; tests never do.
delete process.env.WATCHTOWER_SECRET;
delete process.env.WATCHTOWER_IN_PROCESS;
delete process.env.DEMO_PAYER_SECRET;

// Signs up `count` merchants as the given forwarded client and returns the HTTP statuses.
const signups = async (trustProxy: string, clients: string[]): Promise<number[]> => {
  const server = createApp(
    loadConfig({
      TREASURY_CONTRACT_ID: StrKey.encodeContract(crypto.randomBytes(32)),
      DB_PATH: ":memory:",
      STELLAR_RPC_URL: "http://127.0.0.1:9",
      RATE_LIMIT_PER_MINUTE: "2",
      TRUST_PROXY: trustProxy,
    }),
  );
  const http = await new Promise<ReturnType<typeof server.app.listen>>((r) => {
    const s = server.app.listen(0, "127.0.0.1", () => r(s));
  });
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  const statuses: number[] = [];
  try {
    for (const client of clients) {
      const res = await fetch(`${base}/api/merchants`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": client },
        body: JSON.stringify({ name: "shop", payoutAddress: Keypair.random().publicKey() }),
      });
      await res.arrayBuffer();
      statuses.push(res.status);
    }
  } finally {
    await new Promise<void>((r) => http.close(() => r()));
    server.db.close();
  }
  return statuses;
};

test("behind a trusted proxy the rate limit counts each visitor, not the proxy", async () => {
  const a = "203.0.113.7";
  const b = "203.0.113.8";
  assert.deepEqual(await signups("1", [a, a, a, b]), [201, 201, 429, 201]);
});

test("without a trusted proxy a forwarded header cannot be used to dodge the limit", async () => {
  assert.deepEqual(await signups("0", ["203.0.113.7", "203.0.113.8", "203.0.113.9"]), [201, 201, 429]);
});
