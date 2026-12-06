// Read-only view of the fleet's Bloxchain account for GET /fleet/account. Public client only: role-gated views
// run as the fleet bot (`readAs`), which holds a role that may read them; without it they refuse NoPermission(0x0).
import { getAddress, isAddressEqual, zeroAddress, type Address, type PublicClient } from "viem";
import { EngineBlox, GuardController, SecureOwnable, TxStatus, type TxRecord } from "@bloxchain/sdk";
import { sepolia } from "viem/chains";
import { ENS_V2, predictProxy, registryAbi, resolverSalt } from "@guildhall/ens";
import { SET_TEXT_SELECTOR, heldPayments, pendingRequests, type HeldPayment, type PendingRequest } from "./blox.js";
import { ENS_SETUP_FUNCTIONS, ENS_STAGES, matchSetupRequest, type SetupChild } from "./blox-ens.js";

/** The fleet's agents under this parent are the children whose ENS setup the account files. */
export const AGENTS_PARENT = "agents.guildhall.eth";

/** The registry holding `name`'s labels (its subregistry), or the zero address. */
export async function subregistryOf(pub: PublicClient, name: string): Promise<Address> {
  const read = <T>(address: Address, functionName: string, args: readonly unknown[]) =>
    pub.readContract({ address, abi: registryAbi, functionName, args } as never) as Promise<T>;
  const [label, ...rest] = name.split(".");
  const holder = await read<Address>(await ENS_V2.rootRegistryOf(rest.join("."), pub), "getSubregistry", [rest[0]]);
  return isAddressEqual(holder, zeroAddress) ? zeroAddress : read<Address>(holder, "getSubregistry", [label]);
}

export type FleetAccountView = {
  address: Address; owner: Address; broadcasters: Address[]; bot: Address; timeLockSec: number;
  balance: bigint; whitelisted: number;
  /** Held native transfers (a subset of `pending`, kept for older clients). */
  held: HeldPayment[];
  /** Every time-locked request waiting for the owner, whatever it calls. */
  pending: PendingRequest[];
  /** Whether POST /fleet/account/meta-tx relays owner-signed approvals (the server holds a broadcaster key). */
  ownerRelay: boolean;
};

const HISTORY_PAGE = 1000n; // getTransactionHistory's widest range

export function fleetAccountReader(o: {
  client: PublicClient; address: Address; bot: Address; ownerRelay?: boolean;
  /**
   * The fleet's agents (name, agent address), e.g. from the agent key store: a pending ENS setup request is `planned`
   * only when it is exactly what the fleet files for one of them. Absent: every setup request shows as unexpected.
   */
  children?: () => Promise<{ name: string; agent: Address }[]>;
}): () => Promise<FleetAccountView> {
  const { client, address, bot } = o;
  const resolvers = new Map<string, Address>(); // agent -> the account's predicted resolver (deterministic)
  const setupSelectors = new Set(ENS_STAGES.map((s) => ENS_SETUP_FUNCTIONS[s].selector.toLowerCase()));
  async function setupChildren(): Promise<SetupChild[]> {
    if (!o.children) return [];
    const [kids, registry, nameOwner] = await Promise.all([o.children(), subregistryOf(client, AGENTS_PARENT), so.owner().then(getAddress)]);
    return Promise.all(kids.filter((k) => k.name.endsWith(`.${AGENTS_PARENT}`)).map(async (k) => {
      let resolver = resolvers.get(k.agent.toLowerCase());
      if (!resolver) resolvers.set(k.agent.toLowerCase(), (resolver = await predictProxy(address, resolverSalt(k.agent), client)));
      return { name: k.name, agent: k.agent, account: address, resolver, registry, nameOwner };
    }));
  }
  const so = new SecureOwnable(client, undefined, address, sepolia, bot);
  const guard = new GuardController(client, undefined, address, sepolia, bot);
  const signatures = new Map<string, string>(); // selector -> registered signature; schemas don't change under a request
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
    const native = EngineBlox.NATIVE_TRANSFER_SELECTOR.toLowerCase();
    const unknown = new Set(
      recs.filter((r) => r.status === TxStatus.PENDING).map((r) => r.params.executionSelector.toLowerCase()).filter((s) => s !== native && !signatures.has(s)),
    );
    await Promise.all([...unknown].map(async (s) => {
      try {
        const schema = await guard.getFunctionSchema(s as `0x${string}`);
        if (schema.functionSignature) signatures.set(s, schema.functionSignature);
      } catch { /* not registered: shown as the bare selector */ }
    }));
    // children are read only when a setup request waits; a failed read leaves every setup request unplanned
    const anySetup = recs.some((r) => r.status === TxStatus.PENDING && setupSelectors.has(r.params.executionSelector.toLowerCase()));
    const children = anySetup ? await setupChildren().catch((e) => { console.error("fleet children read failed:", e); return []; }) : [];
    const pending = pendingRequests(recs as TxRecord[], signatures, (r) => matchSetupRequest(r, children));
    return {
      address, owner, broadcasters: [...broadcasters], bot, timeLockSec: Number(lock), balance,
      whitelisted: targets.length, held: heldPayments(recs), pending, ownerRelay: !!o.ownerRelay,
    };
  };
}
