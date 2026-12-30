import { StrKey } from "@stellar/stellar-sdk";
import type { Router } from "express";
import { log } from "../../config";
import {
  paidBy,
  proveSolvency,
  type RuleAttempt,
  rpcSolvencyReader,
  type SolvencyReader,
  type SolvencyReport,
  tryRuleChangesAsAdmin,
} from "../../solvency";
import type { AppContext } from "../context";
import { ApiError } from "../errors";

/** How long one check is served before the chain is read again. */
const FRESH_MS = 5 * 60_000;

/**
 * Proof of solvency, public: what the treasury holds next to what it owes, every liability read
 * back from contract storage, and a lookup of what any address is owed. Reads the chain only;
 * the server contributes nothing but invoice ids, and the check says how many came from where.
 */
export const solvencyRoutes = (
  app: Router,
  ctx: AppContext,
  reader?: SolvencyReader,
  tryRules?: (admin: string) => Promise<RuleAttempt[]>,
): void => {
  const { config, assets, db } = ctx;
  const chain =
    reader ??
    rpcSolvencyReader({
      rpcUrl: config.STELLAR_RPC_URL,
      networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
      treasury: config.TREASURY_CONTRACT_ID,
    });

  const attempt =
    tryRules ??
    ((admin: string) =>
      tryRuleChangesAsAdmin({
        rpcUrl: config.STELLAR_RPC_URL,
        networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
        treasury: config.TREASURY_CONTRACT_ID,
        admin,
        token: config.DEMO_ASSET_CONTRACT_ID,
      }));

  type Checked = SolvencyReport & { ruleChangesByAdminAlone: RuleAttempt[] | null };
  let last: { at: number; report: Checked } | undefined;
  let running: Promise<Checked> | undefined;

  const report = (): Promise<Checked> => {
    if (last && Date.now() - last.at < FRESH_MS) return Promise.resolve(last.report);
    running ??= proveSolvency(chain, {
      treasury: config.TREASURY_CONTRACT_ID,
      assets: assets.map((a) => ({ code: a.code, contract: a.contractId })),
      extraIds: db.allMuxedIds(),
    })
      .then(async (base) => {
        const admin = base.governance.admin;
        const rules = admin ? await attempt(admin).catch(() => null) : null;
        const r: Checked = { ...base, ruleChangesByAdminAlone: rules };
        last = { at: Date.now(), report: r };
        return r;
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  };

  app.get("/api/public/solvency", async (_req, res, next) => {
    try {
      const r = await report();
      res.setHeader("cache-control", "public, max-age=60");
      res.json(r);
    } catch (err) {
      log("warn", "solvency check failed", { error: String((err as Error)?.message ?? err) });
      next(new ApiError(503, "CHAIN_UNAVAILABLE", "could not read the treasury from the network; try again in a minute"));
    }
  });

  /** What one address is owed: as a recipient (from the list) and as a payer (read from the contract). */
  app.get("/api/public/solvency/address/:address", async (req, res, next) => {
    const address = String(req.params.address ?? "");
    if (!StrKey.isValidEd25519PublicKey(address) && !StrKey.isValidContract(address)) {
      return next(new ApiError(400, "INVALID_ADDRESS", "give a G... or C... address"));
    }
    try {
      const r = await report();
      const asRecipient = r.liabilities.flatMap((l) =>
        l.recipients
          .filter((x) => x.to === address)
          .map((x) => ({ id: l.id, asset: l.asset, share: x.bps / 100, invoiceOwesRecipients: l.owedToRecipients })),
      );
      const holding = r.liabilities.map((l) => l.id);
      const asPayer = (await paidBy(chain, address, holding)).map((p) => ({
        ...p,
        asset: r.liabilities.find((l) => l.id === p.id)?.asset ?? "",
      }));
      res.setHeader("cache-control", "no-store");
      res.json({ address, asRecipient, asPayer, checkedAt: new Date().toISOString() });
    } catch (err) {
      log("warn", "solvency lookup failed", { error: String((err as Error)?.message ?? err) });
      next(new ApiError(503, "CHAIN_UNAVAILABLE", "could not read the treasury from the network; try again in a minute"));
    }
  });
};
