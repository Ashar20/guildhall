// Read-only view of the fleet's Bloxchain account for GET /fleet/account. Public client only: role-gated views
// run as the fleet bot (`readAs`), which holds a role that may read them; without it they refuse NoPermission(0x0).
import type { Address, PublicClient } from "viem";
import { GuardController, SecureOwnable } from "@bloxchain/sdk";
import { sepolia } from "viem/chains";
import { SET_TEXT_SELECTOR, heldPayments, type HeldPayment } from "./blox.js";

export type FleetAccountView = {
  address: Address; owner: Address; broadcasters: Address[]; bot: Address; timeLockSec: number;
  balance: bigint; whitelisted: number; held: HeldPayment[];
};

const HISTORY_PAGE = 1000n; // getTransactionHistory's widest range

export function fleetAccountReader(o: { client: PublicClient; address: Address; bot: Address }): () => Promise<FleetAccountView> {
  const { client, address, bot } = o;
  const so = new SecureOwnable(client, undefined, address, sepolia, bot);
  const guard = new GuardController(client, undefined, address, sepolia, bot);
  return async () => {
    const records = async () => {
      const all = [];
      for (let from = 1n; ; from += HISTORY_PAGE) {
        const page = await guard.getTransactionHistory(from, from + HISTORY_PAGE - 1n);
        all.push(...page);
        if (BigInt(page.length) < HISTORY_PAGE) return all;
      }
    };
    const [owner, broadcasters, lock, balance, targets, recs] = await Promise.all([
      so.owner(), so.getBroadcasters(), so.getTimeLockPeriodSec(), client.getBalance({ address }),
      guard.getFunctionWhitelistTargets(SET_TEXT_SELECTOR), records(),
    ]);
    return {
      address, owner, broadcasters: [...broadcasters], bot, timeLockSec: Number(lock), balance,
      whitelisted: targets.length, held: heldPayments(recs),
    };
  };
}
