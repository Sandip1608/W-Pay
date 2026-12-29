import type { Config } from "./config";
import { readTreasuryDeposit, readTreasurySafety } from "./stellar";

const PATIENCE_MS = 45_000;
const STEP_MS = 2_000;
const RECHECK_MS = 60_000;

/**
 * Waiting for the second word on a deposit.
 *
 * When the treasury has a watchtower, the contract accepts the operator's `credit` or `give_back`
 * only for a deposit the watchtower has noted, and noted the same way. The watchtower is another
 * program with another key, usually a few seconds behind the payment. Rather than send a call the
 * contract will refuse, the server waits here for the note to appear.
 *
 * This is timing, not security: if anything here cannot be read the caller simply goes ahead, and
 * the contract gives the answer.
 */
export const createAttestation = (config: Config) => {
  const net = {
    rpcUrl: config.STELLAR_RPC_URL,
    networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
    treasuryContractId: config.TREASURY_CONTRACT_ID,
  };
  let known: { watchtower: string | null; at: number } | undefined;

  /** The treasury's watchtower, asked at most once a minute. Null when none is appointed or it cannot be read. */
  const watchtower = async (): Promise<string | null> => {
    if (known && Date.now() - known.at < RECHECK_MS) return known.watchtower;
    try {
      known = { watchtower: (await readTreasurySafety(net))?.watchtower ?? null, at: Date.now() };
      return known.watchtower;
    } catch {
      return null;
    }
  };

  return {
    watchtower,
    /**
     * Resolves once the watchtower has noted the deposit (or the contract already shows it as dealt
     * with, or the treasury has no watchtower). Rejects if no note appears in time, so that the
     * caller's own retry takes over.
     */
    wait: async (reference: Buffer, patienceMs = PATIENCE_MS): Promise<void> => {
      if (!(await watchtower())) return;
      const until = Date.now() + patienceMs;
      for (;;) {
        try {
          const state = await readTreasuryDeposit({ ...net, reference });
          if (state.note || state.handled) return;
        } catch {
          return;
        }
        if (Date.now() >= until)
          throw new Error("the watchtower has not noted this deposit yet (is a watchtower running for this treasury?)");
        await new Promise((resolve) => setTimeout(resolve, STEP_MS));
      }
    },
  };
};

export type Attestation = ReturnType<typeof createAttestation>;
