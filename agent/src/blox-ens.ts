// Pure pieces of a spawn's Sepolia ENS setup executed BY the fleet's Bloxchain account (fleet account path): the
// three functions the account registers as time-locked executions, their role grants, the encoded requests, gas
// limits, and the resume planner that reads the account's ledger and the chain state. Chain-bound code lives in
// scripts/lib/blox-ens.ts; the flow is driven by scripts/fleet.ts.
//
// A child's ENS setup is three time-locked requests filed by the fleet bot (executeWithTimeLock) and executed only
// once the owner approves each (approveTimeLockExecutionWithMetaTx, CLI or browser wallet):
//   1. deploy   VerifiableFactory.deployProxy(resolverImpl, resolverSalt(agent), initialize(grants, records)): the
//               account deploys the child's PermissionedResolver, so the account is its admin; the identity records
//               (isDeployTextKey / isDeployDataKey) are written by `initialize`'s multicall, which skips role checks
//               while initializing. Only those: Bloxchain stores a request's params in its record at ~3,000 gas per
//               byte, so a deploy carrying every record (6.8 KB) needed ~21.8M gas, over Sepolia's 2^24 cap.
//   2. grants   resolver.multicall([grantSetterRoles ...]): guild.status for the account (that key only); for the
//               agent its own scoreboard keys and the profile texts (CHILD_TEXT_KEYS). Not part of 1:
//               grantSetterRoles checks the caller's admin role even during initialize, and the factory calls it.
//   3. register agentsRegistry.register(label, owner EOA, 0, resolver, OWNER_ROLES, MAX_EXPIRY): the account mints the
//               name (it holds ROLE_REGISTRAR there) to the account's owner EOA (the account itself cannot hold ERC-1155).
// 1 is filed first; 2 and 3 only once the resolver has code (a call to an address without code "succeeds" and does
// nothing, and the name must never point at a resolver without records). Then, once 2 is in place and the child
// holds gas (its funding approved), the CHILD'S OWN KEY writes the profile texts (alias, description, avatar, class,
// agent-context); the setup is complete only with those written. The child is never given guild.status,
// guild.capability, guild.generation, guild.parent or its ENSIP-25 registration.
import { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeFunctionData, isAddressEqual, keccak256, toBytes, toFunctionSelector, zeroAddress, type Address, type Hex } from "viem";
import { EngineBlox, TxAction, TxStatus } from "@bloxchain/sdk";
import {
  AGENT_KEYS, AGENT_SELF_KEYS, ALL_ROLES, ENS_V2, OWNER_ROLES, PAYMENT_PREFERENCE_KEY, ROLE_SET_TEXT, registerSubnameCalldata, resolverAbi,
  resolverSalt, setDataCalldata, setTextCalldata, textSetter,
} from "@guildhall/ens";
import { FLEET_BOT_ROLE, bits, type Grant, type SetupMatch } from "./blox.js";

export type EnsStage = "deploy" | "grants" | "register";
export const ENS_STAGES: readonly EnsStage[] = ["deploy", "grants", "register"];

export type EnsFunction = { stage: EnsStage; signature: string; selector: Hex; operation: string; operationType: Hex; what: string };

const fn = (stage: EnsStage, signature: string, operation: string, what: string): EnsFunction => ({
  stage, signature, selector: toFunctionSelector(signature), operation, operationType: keccak256(toBytes(operation)), what,
});

/** The three functions the account registers (REGISTER_FUNCTION) for a child's ENS setup. */
export const ENS_SETUP_FUNCTIONS: Record<EnsStage, EnsFunction> = {
  deploy: fn("deploy", "deployProxy(address,uint256,bytes)", "ENS_DEPLOY_RESOLVER", "deploy the child's resolver with its records"),
  grants: fn("grants", "multicall(bytes[])", "ENS_RESOLVER_MULTICALL", "grant the child's setter roles on its resolver"),
  register: fn("register", "register(string,address,address,address,uint256,uint64)", "ENS_REGISTER_NAME", "mint the child's name"),
};

/**
 * Supported actions of the registered schemas: the time-locked request (bot), direct approve/cancel after the
 * time-lock and the owner's signed approve/cancel (owner signs, broadcaster submits). No request-and-approve: the
 * bot can never execute these at once.
 */
export const ENS_TIMELOCK_ACTIONS: number[] = [
  TxAction.EXECUTE_TIME_DELAY_REQUEST, TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL,
  TxAction.SIGN_META_APPROVE, TxAction.SIGN_META_CANCEL, TxAction.EXECUTE_META_APPROVE, TxAction.EXECUTE_META_CANCEL,
];

/**
 * Role grants per ENS setup selector (same shape as the native-transfer grants): FLEET_BOT may request (its handler
 * executeWithTimeLock is granted already), BROADCASTER submits the owner's signed approve/cancel, OWNER approves or
 * cancels (signed, or directly after the time-lock).
 */
export function ensSetupGrants(): Grant[] {
  return ENS_STAGES.flatMap((s) => {
    const selector = ENS_SETUP_FUNCTIONS[s].selector;
    return [
      { role: FLEET_BOT_ROLE, selector, bitmap: bits(TxAction.EXECUTE_TIME_DELAY_REQUEST) },
      { role: EngineBlox.BROADCASTER_ROLE as Hex, selector, bitmap: bits(TxAction.EXECUTE_META_APPROVE, TxAction.EXECUTE_META_CANCEL) },
      {
        role: EngineBlox.OWNER_ROLE as Hex, selector,
        bitmap: bits(TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL, TxAction.SIGN_META_APPROVE, TxAction.SIGN_META_CANCEL),
      },
    ];
  });
}

/**
 * The account's root roles on a child resolver it deploys: every role and admin role EXCEPT resolver-wide
 * ROLE_SET_TEXT. The bot's immediate setText path (any key, on whitelisted resolvers) must stay limited to
 * guild.status, which the grants stage gives the account per key; the admin bit of ROLE_SET_TEXT stays, so the
 * account can grant text setters.
 */
export const ACCOUNT_RESOLVER_ROLES: bigint = ALL_ROLES & ~ROLE_SET_TEXT;

// ── the record split ─────────────────────────────────────────────────────────

/** The profile texts the child's own key writes after setup (cosmetic; the grants stage gives it exactly these). */
export const CHILD_TEXT_KEYS = ["alias", "description", "avatar", "class", AGENT_KEYS.context] as const;

const DEPLOY_FIXED_TEXTS: readonly string[] = [AGENT_KEYS.capability, AGENT_KEYS.generation, AGENT_KEYS.status, AGENT_KEYS.parent];

/**
 * Identity / governance texts the deploy writes (the account governs them; the child can never set them):
 * guild.capability, guild.generation, guild.status, guild.parent, the ENSIP-25 agent-registration record and
 * agent-endpoint[<proto>].
 */
export const isDeployTextKey = (k: string): boolean =>
  DEPLOY_FIXED_TEXTS.includes(k) || /^agent-registration\[0x[0-9a-f]+\]\[\d+\]$/i.test(k) || /^agent-endpoint\[[a-z0-9-]+\]$/i.test(k);

/** Data records the deploy writes: the three ENSIP-28 owned-account records and the ENSIP-31 payment preference. */
export const isDeployDataKey = (k: string): boolean =>
  k === "accounts-chains" || /^accounts\[\d+\](\[0x[0-9a-f]{40}\])?$/.test(k) || k === PAYMENT_PREFERENCE_KEY;

export const isChildTextKey = (k: string): boolean => (CHILD_TEXT_KEYS as readonly string[]).includes(k);

/**
 * Splits an agent's records into what the deploy writes and the profile texts the child writes itself. Throws on a
 * key that is neither (a new record must be placed on one side on purpose, never dropped silently).
 */
export function splitRecords(texts: readonly [string, string][], datas: readonly [string, Hex][]): { deployTexts: [string, string][]; childTexts: [string, string][]; datas: [string, Hex][] } {
  const unknown = [...texts.filter(([k]) => !isDeployTextKey(k) && !isChildTextKey(k)).map(([k]) => `text ${k}`), ...datas.filter(([k]) => !isDeployDataKey(k)).map(([k]) => `data ${k}`)];
  if (unknown.length) throw new Error(`records outside the ENS setup split (deploy or child-written): ${unknown.join(", ")}`);
  return { deployTexts: texts.filter(([k]) => isDeployTextKey(k)), childTexts: texts.filter(([k]) => isChildTextKey(k)), datas: [...datas] };
}

/** The profile texts of `c` the child's key writes (CHILD_TEXT_KEYS order). */
export const childTextsOf = (c: Pick<ChildSetup, "texts">): [string, string][] =>
  CHILD_TEXT_KEYS.flatMap((k) => c.texts.filter(([x]) => x === k));

/** Everything a child's ENS setup is built from. `resolver` is the account's factory proxy for the agent (predictProxy). */
export type ChildSetup = {
  name: string;
  agent: Address;
  account: Address;
  resolver: Address;
  registry: Address;
  /**
   * Who the account mints the child's name to: the account's OWNER EOA, as for the deployer-made children. The agents
   * registry is ERC-1155 and the Bloxchain account can't receive tokens (onERC1155Received -> NotSupported).
   */
  nameOwner: Address;
  /** Every text: the deploy writes the identity ones (isDeployTextKey), the child its profile texts (CHILD_TEXT_KEYS). */
  texts: [string, string][];
  datas: [string, Hex][];
};

/** One time-locked request: `params` is the call's ABI-encoded arguments without the selector (Bloxchain prepends it). */
export type EnsRequest = {
  stage: EnsStage; target: Address; selector: Hex; params: Hex; gasLimit: bigint; operationType: Hex; what: string;
};

/** Inner-call gas caps (the record's gasLimit), generous: Sepolia gas is ~0.002 gwei and a starved inner call FAILS the record. */
// Measured with eth_estimateGas on Sepolia (2026-12-06, read-only) for scout.agents.guildhall.eth:
//   deploy   deployProxy with the identity records only (3,680 bytes of params) from the account: 3,022,965 -> 4M;
//   grants   the 9 grantSetterRoles (status + 3 scoreboard + 5 profile texts) on a deployed resolver: 1,686,694 -> 2.2M;
//   register the mint from the account: 516,280 -> 1M.
export const ENS_INNER_GAS: Record<EnsStage, bigint> = { deploy: 4_000_000n, grants: 2_200_000n, register: 1_000_000n };

const args = (data: Hex): Hex => `0x${data.slice(10)}`;
const labelOf = (name: string) => name.split(".")[0]!;

/**
 * The setters of a resolver the deployer made (before the account path): guild.status for the account, the agent's
 * scoreboard keys for the agent (its profile texts were written by the deployer).
 */
export function baseSetterGrants(c: Pick<ChildSetup, "agent" | "account">): { key: string; account: Address }[] {
  return [{ key: AGENT_KEYS.status, account: c.account }, ...AGENT_SELF_KEYS.map((key) => ({ key, account: c.agent }))];
}

/**
 * The setter roles of the grants stage: guild.status for the account (that key only); for the agent its scoreboard
 * keys and its profile texts (CHILD_TEXT_KEYS). Never an identity key (isDeployTextKey) for the agent.
 */
export function setterGrants(c: Pick<ChildSetup, "agent" | "account">): { key: string; account: Address }[] {
  return [...baseSetterGrants(c), ...CHILD_TEXT_KEYS.map((key) => ({ key, account: c.agent }))];
}

/** The resolver's `initialize(grants, calls)` data: the account as admin (ACCOUNT_RESOLVER_ROLES) and the identity records only. */
export function resolverInitData(c: Pick<ChildSetup, "name" | "account" | "resolver" | "texts" | "datas">): Hex {
  const calls = [
    ...c.texts.filter(([k]) => isDeployTextKey(k)).map(([k, v]) => setTextCalldata(c.resolver, c.name, k, v).data),
    ...c.datas.filter(([k]) => isDeployDataKey(k)).map(([k, v]) => setDataCalldata(c.resolver, c.name, k, v).data),
  ];
  return encodeFunctionData({ abi: resolverAbi, functionName: "initialize", args: [[{ account: c.account, roleBitmap: ACCOUNT_RESOLVER_ROLES }], calls] });
}

/** The request for one stage of `c`'s setup. */
export function ensSetupRequest(stage: EnsStage, c: ChildSetup): EnsRequest {
  const f = ENS_SETUP_FUNCTIONS[stage];
  const base = { stage, selector: f.selector, gasLimit: ENS_INNER_GAS[stage], operationType: f.operationType };
  if (stage === "deploy") {
    const params = encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }, { type: "bytes" }],
      [ENS_V2.resolverImpl, resolverSalt(c.agent), resolverInitData(c)],
    );
    const nt = c.texts.filter(([k]) => isDeployTextKey(k)).length, nd = c.datas.filter(([k]) => isDeployDataKey(k)).length;
    return { ...base, target: ENS_V2.factory, params, what: `deploy ${c.name} resolver ${c.resolver} with ${nt} identity text and ${nd} data record(s)` };
  }
  if (stage === "grants") {
    const grants = setterGrants(c);
    const calls = grants.map((g) => encodeFunctionData({ abi: resolverAbi, functionName: "grantSetterRoles", args: [textSetter(g.key), g.account] }));
    return { ...base, target: c.resolver, params: encodeAbiParameters([{ type: "bytes[]" }], [calls]), what: `grant ${c.name} setters: ${grants.map((g) => `${g.key} to ${g.account}`).join(", ")}` };
  }
  return {
    ...base,
    target: c.registry,
    params: args(registerSubnameCalldata(c.registry, labelOf(c.name), c.nameOwner, c.resolver, { roles: OWNER_ROLES }).data),
    what: `mint ${c.name} to the account's owner ${c.nameOwner}, resolver ${c.resolver}`,
  };
}

// ── gas ──────────────────────────────────────────────────────────────────────

const META_BASE_GAS = 3_000_000n; // the meta-tx / request path before the inner call (see scripts/lib/blox.ts)
const words = (params: Hex) => BigInt(Math.ceil((params.length - 2) / 2 / 32));
const bytes = (params: Hex) => BigInt((params.length - 2) / 2);

/**
 * Fallback request gas when eth_estimateGas fails: Bloxchain's executeWithTimeLock stores the params in the record
 * at ~3,000 gas per byte (measured: a 6,784-byte deploy request estimated 21.77M), so 3,200 a byte plus 1M.
 */
export const requestGasFormula = (params: Hex): bigint => 1_000_000n + 3_200n * bytes(params);

/**
 * Gas for the bot's executeWithTimeLock: the node's estimate of that exact call (the request runs no inner call, so
 * the estimate is safe) plus 20%, else requestGasFormula. Throws above TX_GAS_CAP: such a request can't be mined on
 * Sepolia, so nothing is sent.
 */
export function requestGas(params: Hex, estimate?: bigint): bigint {
  const gas = estimate !== undefined ? (estimate * 12n) / 10n : requestGasFormula(params);
  if (gas > TX_GAS_CAP) {
    throw new Error(`request needs ${gas} gas (${estimate !== undefined ? `estimate ${estimate} + 20%` : `formula for ${bytes(params)} bytes of params`}), over the ${TX_GAS_CAP} per-transaction cap (EIP-7825); nothing sent`);
  }
  return gas;
}

/**
 * Gas for the owner's signed approval of a request with inner cap `gasLimit` and `executionParams` (the broadcaster's
 * outer limit): the meta-tx path, the stored params read back and re-hashed, and the inner cap with its 1/64 reserve.
 * Reading the stored params back costs a cold SLOAD (2,100) plus copy and hash per word: 3,000 a word covers it.
 * A native transfer (100k inner, no params) gets ~3.1M, as before; the ENS deploy (4M inner, 3.7 KB) ~7.4M; the
 * grants (2.2M inner, 4.1 KB) ~5.6M.
 * Sepolia caps one transaction at 2^24 gas (EIP-7825), so a request whose approval would need more is refused here.
 * The browser relay must use the same limit, or the inner call starves and the record ends FAILED.
 */
export const TX_GAS_CAP = 16_777_216n;
export function approvalGas(p: { gasLimit: bigint; executionParams: Hex }): bigint {
  const gas = META_BASE_GAS + p.gasLimit + p.gasLimit / 63n + 3_000n * words(p.executionParams);
  if (gas > TX_GAS_CAP) throw new Error(`approval needs ${gas} gas, over the ${TX_GAS_CAP} per-transaction cap (EIP-7825)`);
  return gas;
}

// ── ledger matching and the resume planner ───────────────────────────────────

/** The TxRecord fields a setup request is recognized by. */
export type EnsRecordLike = {
  txId: bigint;
  status: number;
  params: { target: Address; executionSelector: Hex; executionParams: Hex };
};

/** Which stage of `c`'s setup record `r` is, if any (decoded, so a changed record value still matches its stage). */
export function stageOf(r: EnsRecordLike, c: Pick<ChildSetup, "name" | "agent" | "resolver" | "registry">): EnsStage | undefined {
  const sel = r.params.executionSelector.toLowerCase();
  const to = r.params.target;
  try {
    if (sel === ENS_SETUP_FUNCTIONS.deploy.selector && isAddressEqual(to, ENS_V2.factory)) {
      const [, salt] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }], r.params.executionParams);
      return salt === resolverSalt(c.agent) ? "deploy" : undefined;
    }
    if (sel === ENS_SETUP_FUNCTIONS.grants.selector && isAddressEqual(to, c.resolver)) return "grants";
    if (sel === ENS_SETUP_FUNCTIONS.register.selector && isAddressEqual(to, c.registry)) {
      const [label] = decodeAbiParameters([{ type: "string" }], r.params.executionParams);
      return label === labelOf(c.name) ? "register" : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** The full TxRecord params a setup request is checked against its plan by. */
export type EnsRecordFull = {
  params: { target: Address; value: bigint; gasLimit: bigint; operationType: Hex; executionSelector: Hex; executionParams: Hex };
};

/** A child as far as its setup's identity goes (no records). */
export type SetupChild = Pick<ChildSetup, "name" | "agent" | "account" | "resolver" | "registry" | "nameOwner">;

/**
 * The text and data records a deploy request's `initialize` writes, when its every call is a setText or setData;
 * undefined when the params do not decode as deployProxy(_, _, initialize(_, calls)) or a call is anything else.
 * Whether they are on the child's own name, at its resolver, with the planned grants, is checked by re-encoding.
 */
export function deployRecordsOf(params: Hex): { texts: [string, string][]; datas: [string, Hex][] } | undefined {
  try {
    const [, , data] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }], params);
    const init = decodeFunctionData({ abi: resolverAbi, data });
    if (init.functionName !== "initialize") return undefined;
    const [, calls] = init.args as unknown as [unknown, readonly Hex[]];
    const texts: [string, string][] = [], datas: [string, Hex][] = [];
    for (const c of calls) {
      const d = decodeFunctionData({ abi: resolverAbi, data: c });
      if (d.functionName === "setText") texts.push([(d.args as unknown as [Hex, string, string])[1], (d.args as unknown as [Hex, string, string])[2]]);
      else if (d.functionName === "setData") datas.push([(d.args as unknown as [Hex, string, Hex])[1], (d.args as unknown as [Hex, string, Hex])[2]]);
      else return undefined;
    }
    return { texts, datas };
  } catch {
    return undefined;
  }
}

/**
 * The request the fleet would file for `stage` of `c`'s setup, to compare record `r` with: grants and register are
 * fixed by the child; deploy carries the child's records, taken from `r` itself (deployRecordsOf) and re-encoded the
 * way ensSetupRequest does, so only setText/setData on the child's own name at its resolver, with the account as the
 * only admin (ACCOUNT_RESOLVER_ROLES), the official implementation and the child's salt can match. Undefined when
 * the deploy's records can't be read back.
 */
export function plannedRequestFor(stage: EnsStage, r: EnsRecordFull, c: SetupChild): EnsRequest | undefined {
  if (stage !== "deploy") return ensSetupRequest(stage, { ...c, texts: [], datas: [] });
  const recs = deployRecordsOf(r.params.executionParams);
  return recs && ensSetupRequest("deploy", { ...c, ...recs });
}

/** `r` is exactly `req`: target, selector, params, gas limit, operation type, and no value. */
export function matchesRequest(r: EnsRecordFull, req: EnsRequest): boolean {
  const p = r.params;
  return isAddressEqual(p.target, req.target) && p.executionSelector.toLowerCase() === req.selector.toLowerCase() &&
    p.executionParams.toLowerCase() === req.params.toLowerCase() && p.gasLimit === req.gasLimit && p.value === 0n &&
    p.operationType.toLowerCase() === req.operationType.toLowerCase();
}

export const UNEXPECTED = "UNEXPECTED: does not match the planned setup";

/**
 * Which known child's setup `r` is, and whether it is exactly the planned request (matchesRequest against
 * plannedRequestFor). A request with a setup selector that matches no child is returned unplanned and childless;
 * undefined when the selector is not a setup function at all.
 */
export function matchSetupRequest(r: EnsRecordFull & { txId?: bigint; status?: number }, children: readonly SetupChild[]): SetupMatch | undefined {
  const sel = r.params.executionSelector.toLowerCase();
  const bySelector = ENS_STAGES.find((s) => ENS_SETUP_FUNCTIONS[s].selector === sel);
  if (!bySelector) return undefined;
  const rec: EnsRecordLike = { txId: r.txId ?? 0n, status: r.status ?? 0, params: r.params };
  for (const c of children) {
    const stage = stageOf(rec, c);
    if (!stage) continue;
    const req = plannedRequestFor(stage, r, c);
    if (req && matchesRequest(r, req)) return { stage, child: c.name, planned: true, what: `${c.name} ENS ${stage}: ${ENS_SETUP_FUNCTIONS[stage].what}` };
    return { stage, child: c.name, planned: false, what: `${UNEXPECTED}: ${c.name} ENS ${stage} (${ENS_SETUP_FUNCTIONS[stage].signature} on ${r.params.target})` };
  }
  return { stage: bySelector, planned: false, what: `${UNEXPECTED}: ${ENS_SETUP_FUNCTIONS[bySelector].signature} on ${r.params.target} is no known child's setup` };
}

/** What the chain says about a child's setup (account path). */
export type EnsChainState = {
  /** The account's resolver for the agent has code. */
  resolverCode: boolean;
  /** Every setter of the grants stage is held (setterGrants). */
  grantsDone: boolean;
  /** The name's owner in the agents registry, or null when unregistered. */
  nameOwner: Address | null;
  /** The resolver the name points at, or null. */
  nameResolver: Address | null;
  /** Profile texts (CHILD_TEXT_KEYS) not yet equal to the planned value on the resolver (all of them without code). */
  textsMissing: string[];
  /** The child's key holds gas (its funding payment completed, or it has sent a transaction). */
  funded: boolean;
};

export type StageState = { stage: EnsStage; state: "done" | "held" | "cancelled" | "request" | "blocked"; txId?: bigint };
/**
 * The child-written profile texts: done, write (now, by the child's key: grants in place and the child funded), or
 * blocked (`waits` says on what).
 */
export type TextsState = { state: "done" | "write" | "blocked"; missing: string[]; waits?: string };
export type EnsSetupPlan = { stages: StageState[]; texts?: TextsState; conflict?: string };

/** The profile texts' state from the chain: written once the grants are in place and the child holds gas. */
export function textsState(chain: EnsChainState): TextsState {
  const missing = chain.textsMissing;
  if (missing.length === 0) return { state: "done", missing };
  const waits = [!chain.grantsDone && "the grants request", !chain.funded && "the child's funding"].filter(Boolean).join(" and ");
  return waits ? { state: "blocked", missing, waits } : { state: "write", missing };
}

/**
 * Per stage: done (the chain has it), held (a request waits for the owner), cancelled (the owner cancelled the
 * latest request; filed again only with `refile`), request (file it now), blocked (waits for the resolver's code).
 * A FAILED or COMPLETED-but-ineffective latest request is filed again. A name owned by someone else, or pointing at
 * another resolver, is a conflict the account path does not fix.
 */
export function planEnsSetup(chain: EnsChainState, records: EnsRecordLike[], c: Pick<ChildSetup, "name" | "agent" | "account" | "resolver" | "registry" | "nameOwner">, opts: { refile?: boolean } = {}): EnsSetupPlan {
  if (chain.nameOwner && !isAddressEqual(chain.nameOwner, zeroAddress)) {
    if (!isAddressEqual(chain.nameOwner, c.nameOwner)) return { stages: [], conflict: `${c.name} is owned by ${chain.nameOwner}, not the fleet account's owner ${c.nameOwner}` };
    if (!chain.nameResolver || !isAddressEqual(chain.nameResolver, c.resolver)) {
      return { stages: [], conflict: `${c.name} points at resolver ${chain.nameResolver ?? "(none)"}, not the account's ${c.resolver}` };
    }
  }
  const registered = !!chain.nameOwner && !isAddressEqual(chain.nameOwner, zeroAddress);
  const needed: Record<EnsStage, boolean> = { deploy: !chain.resolverCode, grants: !chain.grantsDone, register: !registered };
  const mine = records.map((r) => ({ r, stage: stageOf(r, c) })).filter((x) => x.stage);
  const stages = ENS_STAGES.map((stage): StageState => {
    if (!needed[stage]) return { stage, state: "done" };
    if (stage !== "deploy" && !chain.resolverCode) return { stage, state: "blocked" };
    const ofStage = mine.filter((x) => x.stage === stage).map((x) => x.r).sort((a, b) => (a.txId < b.txId ? -1 : 1));
    const pending = ofStage.find((r) => r.status === TxStatus.PENDING || r.status === TxStatus.EXECUTING);
    if (pending) return { stage, state: "held", txId: pending.txId };
    const latest = ofStage.at(-1);
    if (latest?.status === TxStatus.CANCELLED && !opts.refile) return { stage, state: "cancelled", txId: latest.txId };
    return { stage, state: "request" };
  });
  return { stages, texts: textsState(chain) };
}

/** Complete: every request done AND the child's profile texts written. */
export const setupComplete = (p: EnsSetupPlan) => !p.conflict && p.stages.every((s) => s.state === "done") && p.texts?.state === "done";
export const stagesToRequest = (p: EnsSetupPlan): EnsStage[] => (p.conflict ? [] : p.stages.filter((s) => s.state === "request").map((s) => s.stage));

export const COMPLETE_NOTE = `ENS setup complete (identity records by the fleet account; profile texts ${CHILD_TEXT_KEYS.join(", ")} written by the child's key)`;

/** One line for the operator: "setup held (request #12, #13)", "setup cancelled ...", "setup complete", ... */
export function setupNote(child: string, p: EnsSetupPlan): string {
  if (p.conflict) return `${child} ENS setup blocked: ${p.conflict}`;
  if (setupComplete(p)) return `${child} ${COMPLETE_NOTE}`;
  const held = p.stages.filter((s) => s.state === "held");
  const cancelled = p.stages.filter((s) => s.state === "cancelled");
  const parts: string[] = [];
  if (held.length) parts.push(`setup held (request ${held.map((s) => `#${s.txId}`).join(", ")}: ${held.map((s) => s.stage).join(", ")}): npm run fleet -- --approve <id>, then re-run npm run fleet`);
  if (cancelled.length) parts.push(`setup cancelled by the owner (${cancelled.map((s) => `${s.stage} #${s.txId}`).join(", ")}): npm run fleet -- --refile to request again`);
  const blocked = p.stages.filter((s) => s.state === "blocked");
  if (blocked.length) parts.push(`${blocked.map((s) => s.stage).join(" and ")} follow once the resolver is deployed`);
  const req = stagesToRequest(p);
  if (req.length) parts.push(`to request: ${req.join(", ")}`);
  const t = p.texts;
  if (t?.state === "write") parts.push(`profile texts to write by the child's key: ${t.missing.join(", ")}`);
  else if (t?.state === "blocked") parts.push(`profile texts (${t.missing.join(", ")}) follow by the child's key after ${t.waits}`);
  return `${child} ${parts.join("; ")}`;
}
