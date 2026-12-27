/**
 * Checks every testnet transaction and contract this repository cites, from public sources only.
 * No key, no .env and no W-Pay server: it reads the Markdown files, then asks Stellar's public
 * Horizon and RPC what each transaction did.
 *
 *   npm run verify:evidence            every link in README.md and docs/*.md
 *   npm run verify:evidence -- --json  the same, as JSON
 *
 * For each transaction it reports whether the network recorded it as successful, when, and what
 * money it moved (from, to, amount, and the invoice id when it was paid to a W... address). For
 * each contract it reports whether it is deployed and which code it runs, and it checks that the
 * main treasury runs the code hash the README states. It exits with 1 if anything cited is missing
 * or failed.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readWasmHash } from "../src/lab";

const HORIZON = process.env.HORIZON_URL ?? "https://horizon-testnet.stellar.org";
const RPC = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = "Test SDF Network ; September 2015";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

interface Citation {
  kind: "tx" | "contract";
  id: string;
  /** Where it is cited, and the line's own words about it. */
  file: string;
  line: number;
  says: string;
}

/** Every stellar.expert testnet link in a Markdown file, with what its table row or sentence claims. */
export const citationsIn = (file: string, text: string): Citation[] => {
  const out: Citation[] = [];
  text.split("\n").forEach((row, index) => {
    for (const m of row.matchAll(/stellar\.expert\/explorer\/testnet\/(tx|contract)\/([A-Za-z0-9]+)/g)) {
      const says = row
        .replace(/\[`?([^\]`]*)`?\]\([^)]*\)/g, "$1")
        .replace(/[|*`]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      out.push({ kind: m[1] as Citation["kind"], id: m[2] as string, file, line: index + 1, says: says.slice(0, 110) });
    }
  });
  return out;
};

const getJson = async (url: string): Promise<{ status: number; body: unknown }> => {
  // Horizon is a shared public service: one retry after a pause covers its rate limit.
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (res.status === 429 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    return { status: res.status, body: await res.json().catch(() => null) };
  }
};

interface Movement {
  from?: string;
  to?: string;
  amount?: string;
  asset_code?: string;
  asset_type?: string;
  destination_muxed_id?: string;
}

const short = (a: string | undefined): string => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : "?");

const checkTx = async (hash: string): Promise<{ ok: boolean; detail: string }> => {
  const tx = await getJson(`${HORIZON}/transactions/${hash}`);
  if (tx.status === 404) return { ok: false, detail: "not found on the network" };
  const t = tx.body as { successful?: boolean; created_at?: string; ledger?: number } | null;
  if (tx.status !== 200 || !t) return { ok: false, detail: `Horizon answered ${tx.status}` };
  if (!t.successful) return { ok: false, detail: `recorded as FAILED in ledger ${t.ledger}` };
  const ops = await getJson(`${HORIZON}/transactions/${hash}/operations?limit=20`);
  const records = (ops.body as { _embedded?: { records?: { asset_balance_changes?: Movement[] }[] } } | null)?._embedded?.records ?? [];
  const moves = records
    .flatMap((r) => r.asset_balance_changes ?? [])
    .map(
      (m) =>
        `${m.amount} ${m.asset_type === "native" ? "XLM" : (m.asset_code ?? "?")} ${short(m.from)}→${short(m.to)}${m.destination_muxed_id ? ` (invoice id ${m.destination_muxed_id})` : ""}`,
    );
  return { ok: true, detail: `${t.created_at} ledger ${t.ledger}${moves.length > 0 ? `: ${moves.join("; ")}` : ""}` };
};

const checkContract = async (id: string): Promise<{ ok: boolean; detail: string; wasmHash?: string }> => {
  try {
    const wasmHash = await readWasmHash({ rpcUrl: RPC, networkPassphrase: PASSPHRASE }, id);
    return { ok: true, detail: `deployed, runs code ${wasmHash}`, wasmHash };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
};

/** Runs `task` over `items`, at most `width` at a time, keeping the order. */
const pooled = async <T, R>(items: T[], width: number, task: (item: T) => Promise<R>): Promise<R[]> => {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await task(items[index] as T);
      }
    }),
  );
  return results;
};

const main = async (): Promise<void> => {
  const files = [
    "README.md",
    ...fs
      .readdirSync(path.join(root, "docs"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => `docs/${f}`),
  ];
  const all = files.flatMap((f) => citationsIn(f, fs.readFileSync(path.join(root, f), "utf8")));
  // The same transaction is often cited in several places: check it once, report its first mention.
  const unique = [...new Map(all.map((c) => [`${c.kind}:${c.id}`, c])).values()];
  const results = await pooled(unique, 4, async (c) => ({ ...c, ...(c.kind === "tx" ? await checkTx(c.id) : await checkContract(c.id)) }));

  // The README names the code hash the main treasury runs: hold the chain against it.
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  const stated = /Treasury wasm hash \| `([0-9a-f]{64})`/.exec(readme)?.[1];
  const treasuryId = /Treasury contract \| \[`(C[A-Z2-7]{55})`\]/.exec(readme)?.[1];
  const treasury = results.find((r) => r.kind === "contract" && r.id === treasuryId) as { wasmHash?: string } | undefined;
  const codeOk = Boolean(stated && treasury?.wasmHash === stated);

  const failed = results.filter((r) => !r.ok);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ horizon: HORIZON, rpc: RPC, checked: results.length, failed: failed.length, codeOk, results }, null, 2));
  } else {
    console.log(`Checking ${results.length} citations against ${HORIZON} and ${RPC}\n`);
    for (const r of results) {
      console.log(
        `${r.ok ? "✓" : "✗"} ${r.kind === "tx" ? "tx      " : "contract"} ${r.id.slice(0, 8)}…${r.id.slice(-8)}  ${r.file}:${r.line}`,
      );
      console.log(`    cited as: ${r.says}`);
      console.log(`    network:  ${r.detail}`);
    }
    console.log(
      `\n${codeOk ? "✓" : "✗"} main treasury ${treasuryId ?? "(not found in README)"} runs the code hash the README states (${stated ?? "none stated"})`,
    );
    console.log(
      `\n${results.length - failed.length} of ${results.length} citations hold${failed.length > 0 ? `, ${failed.length} do not` : ""}.`,
    );
  }
  if (failed.length > 0 || !codeOk) process.exit(1);
};

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await main();
