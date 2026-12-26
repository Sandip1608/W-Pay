import { type Config, log } from "./config";
import { readTreasurySafety, submitTreasuryHeartbeat } from "./stellar";

/**
 * Keeps the treasury's record of the operator fresh. The contract lets payers take their money
 * back once the operator has been silent for `reclaimAfter` seconds; a service that is running but
 * has had no payments for a while must not look dead. Every payment, payout and refund already
 * counts as a sign of life, so this only sends a heartbeat when half the period has gone by quietly.
 */
export const createKeepalive = (config: Config) => {
  const adminSecret = config.TREASURY_ADMIN_SECRET ?? config.DEMO_PAYER_SECRET;
  const net = {
    rpcUrl: config.STELLAR_RPC_URL,
    networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
    treasuryContractId: config.TREASURY_CONTRACT_ID,
  };
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let unsupportedLogged = false;

  /** True when a heartbeat was sent. */
  const check = async (now: () => number = Date.now): Promise<boolean> => {
    if (!adminSecret) return false;
    const safety = await readTreasurySafety(net);
    if (!safety) {
      if (!unsupportedLogged) log("info", "treasury has no payer reclaim (older contract): no heartbeat needed");
      unsupportedLogged = true;
      return false;
    }
    const silentFor = Math.floor(now() / 1000) - safety.lastSeen;
    if (silentFor < safety.reclaimAfter / 2) return false;
    const tx = await submitTreasuryHeartbeat({ ...net, adminSecret });
    log("info", "treasury heartbeat sent", { txHash: tx.txHash, silentForSeconds: safety.lastSeen === 0 ? null : silentFor });
    return true;
  };

  const run = (): void => {
    running = check()
      .then(() => undefined)
      .catch((err: unknown) =>
        log("warn", "treasury heartbeat check failed (will retry)", { error: err instanceof Error ? err.message : String(err) }),
      );
  };

  return {
    check,
    /** Checks now and then every `everyMs` (default: hourly). */
    start: (everyMs = 3_600_000): void => {
      if (timer || !adminSecret) return;
      run();
      timer = setInterval(run, everyMs);
      timer.unref();
    },
    stop: async (): Promise<void> => {
      clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
};
