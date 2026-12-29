/**
 * Builds public/vendor/wallets-kit.js: Stellar Wallets Kit with the wallets the hosted checkout offers,
 * as one file served from W-Pay's own origin (the page's content security policy allows no outside
 * scripts). Run by `npm run build:wallets`, before the tests, and in the Docker image.
 *
 * Only wallets that need no extra setup are included: Varial (Freighter), xBull, Albedo, the LOBSTR
 * extension, Hana, Rabet, MetaMask (Stellar snap), Bitget, OneKey, Klever, D'CENT, Scopuly, and the
 * custody platforms Fordefi and Cactus Link. Left out: WalletConnect (LOBSTR mobile; 2 MB and a Reown
 * project id), HOT (300 KB), Ledger and Trezor (hardware transports).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outfile = path.join(root, "public", "vendor", "wallets-kit.js");

const entry = `
import { StellarWalletsKit } from "@creit.tech/stellar-wallets-kit/sdk";
import { Networks } from "@creit.tech/stellar-wallets-kit/types";
import { AlbedoModule } from "@creit.tech/stellar-wallets-kit/modules/albedo";
import { HanaModule } from "@creit.tech/stellar-wallets-kit/modules/hana";
import { LobstrModule } from "@creit.tech/stellar-wallets-kit/modules/lobstr";
import { RabetModule } from "@creit.tech/stellar-wallets-kit/modules/rabet";
import { VarialModule } from "@creit.tech/stellar-wallets-kit/modules/varial";
import { xBullModule } from "@creit.tech/stellar-wallets-kit/modules/xbull";
import { MetaMaskModule } from "@creit.tech/stellar-wallets-kit/modules/metamask";
import { BitgetModule } from "@creit.tech/stellar-wallets-kit/modules/bitget";
import { OneKeyModule } from "@creit.tech/stellar-wallets-kit/modules/onekey";
import { KleverModule } from "@creit.tech/stellar-wallets-kit/modules/klever";
import { DcentModule } from "@creit.tech/stellar-wallets-kit/modules/dcent";
import { ScopulyModule } from "@creit.tech/stellar-wallets-kit/modules/scopuly";
import { FordefiModule } from "@creit.tech/stellar-wallets-kit/modules/fordefi";
import { CactusLinkModule } from "@creit.tech/stellar-wallets-kit/modules/cactuslink";
window.WPayWallets = {
  StellarWalletsKit,
  Networks,
  modules: () => [
    new VarialModule(), new xBullModule(), new AlbedoModule(), new LobstrModule(), new HanaModule(), new RabetModule(),
    new MetaMaskModule(), new BitgetModule(), new OneKeyModule(), new KleverModule(), new DcentModule(), new ScopulyModule(),
    new FordefiModule(), new CactusLinkModule(),
  ],
};
`;

fs.mkdirSync(path.dirname(outfile), { recursive: true });
const result = await build({
  stdin: { contents: entry, resolveDir: root, loader: "js" },
  bundle: true,
  minify: true,
  format: "iife",
  target: "es2020",
  outfile,
  define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
  legalComments: "eof",
  logLevel: "warning",
});
if (result.errors.length > 0) process.exit(1);
console.log(`wrote ${path.relative(root, outfile)} (${Math.round(fs.statSync(outfile).size / 1024)} KB)`);
