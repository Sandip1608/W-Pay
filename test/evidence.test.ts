import assert from "node:assert/strict";
import { test } from "node:test";
import { citationsIn } from "../scripts/verify-evidence";

const TX = "e2d6b57125643833f8176d4e824e354494ba2e04a7a1eb955189a30a31be4596";
const CONTRACT = "CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3";

test("every explorer link in a document is found, with the claim made on its line", () => {
  const text = [
    "# Evidence",
    `| Invoice payment to a \`W...\` address | [\`e2d6b571…31be4596\`](https://stellar.expert/explorer/testnet/tx/${TX}) |`,
    "no link here",
    `The treasury is [\`${CONTRACT}\`](https://stellar.expert/explorer/testnet/contract/${CONTRACT}).`,
  ].join("\n");
  const found = citationsIn("README.md", text);
  assert.deepEqual(
    found.map((c) => [c.kind, c.id, c.line]),
    [
      ["tx", TX, 2],
      ["contract", CONTRACT, 4],
    ],
  );
  assert.equal(found[0]?.says, "Invoice payment to a W... address e2d6b571…31be4596");
});

test("links to other networks are not testnet evidence", () => {
  assert.deepEqual(citationsIn("x.md", `https://stellar.expert/explorer/public/tx/${TX}`), []);
});
