import type { Request, Router } from "express";
import { type LabRun, sharesOf } from "../../lab";
import { fromStroops } from "../../stellar";
import type { AppContext } from "../context";
import { ApiError } from "../errors";

/**
 * The "operator is gone" lab (`/lab`): a treasury whose operator key was thrown away, which the
 * visitor empties the only two ways its contract allows. Served only when `DEMO_LAB` is on, and
 * only on testnet.
 */
export const labRoutes = (app: Router, ctx: AppContext): void => {
  const { lab, limit, config } = ctx;
  const tx = (hash: string | undefined): string | null => (hash ? `${ctx.explorerTx}${hash}` : null);
  const contractUrl = (id: string): string => `${ctx.explorerTx.replace(/tx\/$/, "contract/")}${id}`;

  const toDto = async (run: LabRun) => {
    // The page is still useful when the RPC cannot be read: it then shows what was recorded at setup.
    const live = await lab.state(run).catch(() => undefined);
    const shares = sharesOf(live?.invoice);
    const lastSeen = live?.lastSeen ?? run.lastSeen;
    const reclaimAfter = live?.reclaimAfter ?? run.reclaimAfter;
    return {
      id: run.id,
      treasury: run.treasury,
      treasuryUrl: contractUrl(run.treasury),
      wasmHash: run.wasmHash,
      liveTreasury: config.TREASURY_CONTRACT_ID,
      liveTreasuryUrl: contractUrl(config.TREASURY_CONTRACT_ID),
      wAddress: run.wAddress,
      muxedId: run.muxedId,
      operator: run.operator,
      // Throwaway testnet keys, shown on purpose: the same calls can be made from any terminal.
      payer: run.payer,
      merchant: run.merchant,
      paid: fromStroops(run.paid),
      earned: fromStroops(run.earned),
      setup: {
        deploy: tx(run.txs.deploy),
        period: tx(run.txs.period),
        payment: tx(run.txs.payment),
        credit: tx(run.txs.credit),
      },
      lastSeen,
      reclaimAfter,
      opensAt: lastSeen + reclaimAfter,
      onChain: live?.invoice
        ? {
            holds: fromStroops(shares.holds),
            owedToMerchant: fromStroops(shares.owedToMerchant),
            payersRest: fromStroops(shares.payersRest),
            paidOut: fromStroops(live.invoice.paidOut),
            refunded: fromStroops(live.invoice.refunded),
          }
        : null,
      collectTx: run.collectTx ?? null,
      collectUrl: tx(run.collectTx),
      reclaimTx: run.reclaimTx ?? null,
      reclaimUrl: tx(run.reclaimTx),
    };
  };

  const runOf = (req: Request): LabRun => {
    if (!lab.enabled) throw new ApiError(404, "LAB_DISABLED", "the lab is not switched on for this server (DEMO_LAB=true, testnet only)");
    const run = lab.find(String(req.params.id));
    if (!run) throw new ApiError(404, "NOT_FOUND", "no such lab run");
    return run;
  };

  app.get("/api/lab", async (_req, res) => {
    const run = lab.enabled ? lab.current() : undefined;
    res.setHeader("cache-control", "no-store");
    res.json({ ...lab.status(), now: Math.floor(Date.now() / 1000), run: run ? await toDto(run) : null });
  });

  app.get("/api/lab/runs/:id", async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.json({ now: Math.floor(Date.now() / 1000), run: await toDto(runOf(req)) });
  });

  for (const kind of ["collect", "reclaim"] as const) {
    app.post(`/api/lab/runs/:id/${kind}`, async (req, res) => {
      limit.check(req, res, "lab");
      const run = runOf(req);
      const outcome = await (kind === "collect" ? lab.collect(run.id) : lab.reclaim(run.id));
      if (!outcome) throw new ApiError(404, "NOT_FOUND", "no such lab run");
      res.json({
        outcome: outcome.ok ? { ...outcome, explorerUrl: tx(outcome.txHash) } : outcome,
        now: Math.floor(Date.now() / 1000),
        run: await toDto(run),
      });
    });
  }

  // Every theft attempt is a simulation: nothing is sent, and the network's own answer is reported.
  app.post("/api/lab/runs/:id/attacks", async (req, res) => {
    limit.check(req, res, "lab");
    const run = runOf(req);
    const attacks = await lab.attacks(run).catch((err: unknown) => {
      throw new ApiError(502, "RPC_UNAVAILABLE", "the attempts could not be simulated on the network", String(err));
    });
    res.json({ treasury: run.treasury, rpcUrl: config.STELLAR_RPC_URL, attacks });
  });
};
