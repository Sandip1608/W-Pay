import assert from "node:assert/strict";
import { test } from "node:test";
import { signBody, verifySignature } from "../src/webhook";

test("signBody is a stable HMAC-SHA256 over the raw body", () => {
  // RFC 4231 test case 2
  assert.equal(signBody("Jefe", "what do ya want for nothing?"), "sha256=5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
  assert.equal(signBody("s", Buffer.from("abc")), signBody("s", "abc"));
});

test("verifySignature accepts only the exact signature", () => {
  const body = JSON.stringify({ type: "invoice.status_changed" });
  const sig = signBody("secret", body);
  assert.equal(verifySignature("secret", body, sig), true);
  assert.equal(verifySignature("secret", Buffer.from(body), sig), true);
  assert.equal(verifySignature("other-secret", body, sig), false);
  assert.equal(verifySignature("secret", `${body} `, sig), false);
  assert.equal(verifySignature("secret", body, undefined), false);
  assert.equal(verifySignature("secret", body, ""), false);
  assert.equal(verifySignature("secret", body, sig.slice(0, -2)), false);
  assert.equal(verifySignature("secret", body, sig.replace("sha256=", "")), false);
});
