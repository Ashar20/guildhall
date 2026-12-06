import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeFunctionData, toFunctionSelector, type Address, type Hex } from "viem";
import { EngineBlox, TxAction, TxStatus } from "@bloxchain/sdk";
import { AGENT_KEYS, AGENT_SELF_KEYS, ENS_V2, OWNER_ROLES, ROLE_SET_TEXT, factoryAbi, registryAbi, resolverAbi, resolverSalt, textSetter } from "@guildhall/ens";
import { FLEET_BOT_ROLE, pendingRequests } from "../src/blox.js";
import { decodeParams, formatDecoded } from "../src/decode-call.js";
import {
  ACCOUNT_RESOLVER_ROLES, CHILD_TEXT_KEYS, ENS_INNER_GAS, ENS_SETUP_FUNCTIONS, ENS_TIMELOCK_ACTIONS, approvalGas, TX_GAS_CAP, childTextsOf, ensSetupGrants,
  ensSetupRequest, isDeployDataKey, isDeployTextKey, planEnsSetup, matchSetupRequest, requestGas, requestGasFormula, setterGrants, setupComplete, splitRecords, setupNote, stageOf, stagesToRequest, type ChildSetup, type EnsChainState, type EnsRecordFull, type EnsRecordLike, type SetupChild,
} from "../src/blox-ens.js";

const account = "0x00000000000000000000000000000000000000ac" as Address;
const agent = "0x00000000000000000000000000000000000000a9" as Address;
const other = "0x00000000000000000000000000000000000000b0" as Address;
const owner = "0x00000000000000000000000000000000000000e0" as Address;
const resolver = "0x00000000000000000000000000000000000000e5" as Address;
const registry = "0x00000000000000000000000000000000000000f1" as Address;
const name = "kid-g2.agents.guildhall.eth";
const cs: ChildSetup = {
  name, agent, account, resolver, registry, nameOwner: owner,
  texts: [["alias", "Kid"], [AGENT_KEYS.status, "active"], ["guild.generation", "2"]],
  datas: [["accounts-chains", "0x01"]],
};
const fresh: EnsChainState = { resolverCode: false, grantsDone: false, nameOwner: null, nameResolver: null, textsMissing: [...CHILD_TEXT_KEYS], funded: false };
const deployed: EnsChainState = { ...fresh, resolverCode: true };
const finished: EnsChainState = { resolverCode: true, grantsDone: true, nameOwner: owner, nameResolver: resolver, textsMissing: [], funded: true };

const rec = (stage: "deploy" | "grants" | "register", status: number, txId: bigint, c: ChildSetup = cs): EnsRecordLike => {
  const r = ensSetupRequest(stage, c);
  return { txId, status, params: { target: r.target, executionSelector: r.selector, executionParams: r.params } };
};
const states = (p: ReturnType<typeof planEnsSetup>) => Object.fromEntries(p.stages.map((s) => [s.stage, s.txId !== undefined ? `${s.state} #${s.txId}` : s.state]));

test("the registered signatures are the selectors the ENS contracts expose", () => {
  assert.equal(ENS_SETUP_FUNCTIONS.deploy.selector, toFunctionSelector(factoryAbi.find((f) => f.name === "deployProxy")!));
  assert.equal(ENS_SETUP_FUNCTIONS.register.selector, toFunctionSelector(registryAbi.find((f) => f.name === "register")!));
  assert.equal(ENS_SETUP_FUNCTIONS.grants.selector, toFunctionSelector(resolverAbi.find((f) => f.name === "multicall")!));
  assert.equal(new Set(Object.values(ENS_SETUP_FUNCTIONS).map((f) => f.operationType)).size, 3);
});

test("ENS setup grants: bot requests, broadcaster submits the owner's signed review, owner reviews; never at once", () => {
  const g = ensSetupGrants();
  assert.equal(g.length, 9);
  const schema = ENS_TIMELOCK_ACTIONS.reduce((m, a) => m | (1 << a), 0);
  const signMeta = [TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.SIGN_META_APPROVE, TxAction.SIGN_META_CANCEL].reduce((m, a) => m | (1 << a), 0);
  const execMeta = [TxAction.EXECUTE_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_APPROVE, TxAction.EXECUTE_META_CANCEL].reduce((m, a) => m | (1 << a), 0);
  for (const x of g) {
    assert.equal(x.bitmap & ~schema, 0, "only bits the schema supports");
    assert.ok(!((x.bitmap & signMeta) && (x.bitmap & execMeta)), "no grant mixes sign and execute meta bits");
  }
  assert.ok(!ENS_TIMELOCK_ACTIONS.includes(TxAction.SIGN_META_REQUEST_AND_APPROVE) && !ENS_TIMELOCK_ACTIONS.includes(TxAction.EXECUTE_META_REQUEST_AND_APPROVE));
  const bot = g.filter((x) => x.role === FLEET_BOT_ROLE);
  assert.deepEqual(bot.map((x) => x.bitmap), [1, 1, 1]);
  const br = g.filter((x) => x.role === EngineBlox.BROADCASTER_ROLE);
  assert.deepEqual(br.map((x) => x.bitmap), [384, 384, 384]);
  const owner = g.filter((x) => x.role === EngineBlox.OWNER_ROLE);
  assert.deepEqual(owner.map((x) => x.bitmap), [54, 54, 54]);
});

test("the account administers its child resolvers but holds no resolver-wide setText", () => {
  assert.equal(ACCOUNT_RESOLVER_ROLES & ROLE_SET_TEXT, 0n);
  assert.equal(ACCOUNT_RESOLVER_ROLES & (ROLE_SET_TEXT << 128n), ROLE_SET_TEXT << 128n);
});

test("deploy request: the factory deploys the agent's resolver; initialize makes the account admin and writes the identity records only", () => {
  const r = ensSetupRequest("deploy", cs);
  assert.equal(r.target, ENS_V2.factory);
  assert.equal(r.gasLimit, ENS_INNER_GAS.deploy);
  const [impl, salt, init] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }], r.params);
  assert.equal(impl.toLowerCase(), ENS_V2.resolverImpl);
  assert.equal(salt, resolverSalt(agent));
  const { functionName, args } = decodeFunctionData({ abi: resolverAbi, data: init as Hex });
  assert.equal(functionName, "initialize");
  const [grants, calls] = args as unknown as [{ account: Address; roleBitmap: bigint }[], Hex[]];
  assert.deepEqual(grants.map((g) => [g.account.toLowerCase(), g.roleBitmap]), [[account, ACCOUNT_RESOLVER_ROLES]]);
  const decoded = calls.map((c) => decodeFunctionData({ abi: resolverAbi, data: c }));
  // alias is a profile text: the child's key writes it later, the deploy does not carry it
  assert.deepEqual(decoded.map((d) => d.functionName), ["setText", "setText", "setData"]);
  assert.deepEqual(decoded.map((d) => (d.args as unknown[])[1]), [AGENT_KEYS.status, "guild.generation", "accounts-chains"]);
  assert.match(r.what, /2 identity text and 1 data record/);
});

test("record split: identity records in the deploy, the five profile texts by the child, anything else refused", () => {
  const reg = "agent-registration[0x000100000101145a0b54d5dc17e0aadc383d2db43b0a0d3e029c4c][7]";
  for (const k of ["guild.capability", "guild.generation", "guild.status", "guild.parent", reg, "agent-endpoint[a2a]"]) assert.ok(isDeployTextKey(k), k);
  for (const k of CHILD_TEXT_KEYS) assert.ok(!isDeployTextKey(k), k);
  for (const k of ["accounts[1413687369]", "accounts-chains", "accounts[1413687369][0x00000000000000000000000000000000000000a9]", "payment-preference"]) assert.ok(isDeployDataKey(k), k);
  const texts: [string, string][] = [["alias", "A"], ["guild.status", "active"], ["agent-context", "c"], ["description", "d"], ["avatar", "v"], ["class", "Agent"], [reg, "1"]];
  const split = splitRecords(texts, [["accounts-chains", "0x01"]]);
  assert.deepEqual(split.deployTexts.map(([k]) => k), ["guild.status", reg]);
  assert.deepEqual(split.childTexts.map(([k]) => k), ["alias", "agent-context", "description", "avatar", "class"]);
  assert.deepEqual(childTextsOf({ texts }).map(([k]) => k), [...CHILD_TEXT_KEYS]);
  assert.throws(() => splitRecords([["url", "x"]], []), /outside the ENS setup split.*text url/);
  assert.throws(() => splitRecords([], [["contenthash", "0x"]]), /data contenthash/);
});

test("the child is granted its scoreboard keys and the five profile texts, never an identity key", () => {
  const g = setterGrants({ agent, account });
  const mine = g.filter((x) => x.account === agent).map((x) => x.key);
  assert.deepEqual(mine, [...AGENT_SELF_KEYS, ...CHILD_TEXT_KEYS]);
  for (const k of mine) assert.ok(!isDeployTextKey(k), k);
  for (const k of ["guild.status", "guild.capability", "guild.generation", "guild.parent"]) assert.ok(!mine.includes(k as never), k);
  assert.deepEqual(g.filter((x) => x.account === account).map((x) => x.key), [AGENT_KEYS.status]);
});

test("grants request: guild.status setter for the account; the scoreboard and profile-text setters for the agent, on the child's resolver", () => {
  const r = ensSetupRequest("grants", cs);
  assert.equal(r.target, resolver);
  const [calls] = decodeAbiParameters([{ type: "bytes[]" }], r.params);
  const decoded = calls.map((c) => decodeFunctionData({ abi: resolverAbi, data: c }));
  assert.ok(decoded.every((d) => d.functionName === "grantSetterRoles"));
  assert.deepEqual(
    decoded.map((d) => [(d.args as [Hex, Address])[0], (d.args as [Hex, Address])[1].toLowerCase()]),
    [[textSetter(AGENT_KEYS.status), account], ...[...AGENT_SELF_KEYS, ...CHILD_TEXT_KEYS].map((k) => [textSetter(k), agent])],
  );
});

test("register request: the account mints the label to its owner EOA with owner roles, pointing at the resolver", () => {
  const r = ensSetupRequest("register", cs);
  assert.equal(r.target, registry);
  const fn = registryAbi.find((f) => f.name === "register")!;
  const [label, owner, sub, res, roles] = decodeAbiParameters(fn.inputs, r.params) as unknown as [string, Address, Address, Address, bigint];
  assert.deepEqual([label, owner.toLowerCase(), sub, res.toLowerCase(), roles], ["kid-g2", owner.toLowerCase(), "0x0000000000000000000000000000000000000000", resolver, OWNER_ROLES]);
});

test("gas: request from the estimate +20% (else 3,200 a byte + 1M), refused over 2^24; approval covers the inner cap", () => {
  const deploy = ensSetupRequest("deploy", cs);
  assert.equal(requestGas(deploy.params, 5_000_000n), 6_000_000n);
  assert.equal(requestGas(deploy.params), requestGasFormula(deploy.params));
  assert.equal(requestGasFormula(`0x${"ab".repeat(1000)}`), 4_200_000n);
  // the live failure: 6,784 bytes of params estimated 21.77M; the old 3M + 25k a word gave 8.3M and ran out of gas
  assert.throws(() => requestGas(`0x${"ab".repeat(6_784)}`, 21_770_000n), /estimate 21770000 \+ 20%.*EIP-7825.*nothing sent/);
  assert.throws(() => requestGas(`0x${"ab".repeat(6_784)}`), /formula for 6784 bytes.*EIP-7825/);
  assert.ok(requestGas("0x", 13_981_013n) <= TX_GAS_CAP);
  assert.throws(() => requestGas("0x", 13_981_015n), /EIP-7825/);
  assert.ok(requestGas(`0x${"ab".repeat(4_930)}`) <= TX_GAS_CAP);
  assert.throws(() => requestGas(`0x${"ab".repeat(4_931)}`), /request needs .*EIP-7825/);
  assert.ok(approvalGas({ gasLimit: deploy.gasLimit, executionParams: deploy.params }) > deploy.gasLimit + 3_000_000n);
  const native = approvalGas({ gasLimit: 100_000n, executionParams: "0x" });
  assert.ok(native > 3_000_000n && native < 3_200_000n);
  // a deploy carrying ~7.2 KB of params (every record, before the split) still fits the per-tx cap on approval (EIP-7825, 2^24)
  const big = approvalGas({ gasLimit: ENS_INNER_GAS.deploy, executionParams: `0x${"ab".repeat(7_400)}` });
  assert.ok(big < TX_GAS_CAP, `deploy approval ${big}`);
  assert.throws(() => approvalGas({ gasLimit: 16_000_000n, executionParams: "0x" }), /EIP-7825/);
});

test("records are matched to their stage by target and decoded args, not another child's", () => {
  const twin: ChildSetup = { ...cs, name: "twin.agents.guildhall.eth", agent: other, resolver: other };
  assert.equal(stageOf(rec("deploy", TxStatus.PENDING, 1n), cs), "deploy");
  assert.equal(stageOf(rec("deploy", TxStatus.PENDING, 1n, twin), cs), undefined);
  assert.equal(stageOf(rec("register", TxStatus.PENDING, 2n, twin), cs), undefined);
  assert.equal(stageOf(rec("grants", TxStatus.PENDING, 3n), cs), "grants");
  const native: EnsRecordLike = { txId: 4n, status: TxStatus.PENDING, params: { target: resolver, executionSelector: EngineBlox.NATIVE_TRANSFER_SELECTOR as Hex, executionParams: "0x" } };
  assert.equal(stageOf(native, cs), undefined);
});

test("plan: a new child files only the deploy; grants and mint wait for the resolver's code", () => {
  const p = planEnsSetup(fresh, [], cs);
  assert.deepEqual(states(p), { deploy: "request", grants: "blocked", register: "blocked" });
  assert.deepEqual(stagesToRequest(p), ["deploy"]);
  assert.match(setupNote(name, p), /to request: deploy/);
});

test("plan: a pending deploy is held, never filed twice", () => {
  const p = planEnsSetup(fresh, [rec("deploy", TxStatus.PENDING, 7n)], cs);
  assert.deepEqual(states(p), { deploy: "held #7", grants: "blocked", register: "blocked" });
  assert.deepEqual(stagesToRequest(p), []);
  assert.match(setupNote(name, p), /setup held \(request #7: deploy\)/);
});

test("plan: a cancelled request waits for --refile; a FAILED one is filed again", () => {
  const cancelled = [rec("deploy", TxStatus.CANCELLED, 7n)];
  assert.deepEqual(states(planEnsSetup(fresh, cancelled, cs)), { deploy: "cancelled #7", grants: "blocked", register: "blocked" });
  assert.match(setupNote(name, planEnsSetup(fresh, cancelled, cs)), /--refile/);
  assert.deepEqual(stagesToRequest(planEnsSetup(fresh, cancelled, cs, { refile: true })), ["deploy"]);
  assert.deepEqual(stagesToRequest(planEnsSetup(fresh, [rec("deploy", TxStatus.FAILED, 7n)], cs)), ["deploy"]);
  // a later pending request after a cancel is held
  assert.deepEqual(states(planEnsSetup(fresh, [...cancelled, rec("deploy", TxStatus.PENDING, 9n)], cs)).deploy, "held #9");
});

test("plan: once deployed, grants and mint are filed together; then held; then complete", () => {
  const after = [rec("deploy", TxStatus.COMPLETED, 7n)];
  assert.deepEqual(stagesToRequest(planEnsSetup(deployed, after, cs)), ["grants", "register"]);
  const held = [...after, rec("grants", TxStatus.PENDING, 8n), rec("register", TxStatus.PENDING, 9n)];
  const p = planEnsSetup(deployed, held, cs);
  assert.deepEqual(states(p), { deploy: "done", grants: "held #8", register: "held #9" });
  assert.match(setupNote(name, p), /request #8, #9/);
  const half: EnsChainState = { ...deployed, nameOwner: owner, nameResolver: resolver };
  assert.deepEqual(states(planEnsSetup(half, held, cs)), { deploy: "done", grants: "held #8", register: "done" });
  const done = planEnsSetup(finished, held, cs);
  assert.ok(setupComplete(done));
  assert.match(setupNote(name, done), /ENS setup complete .*profile texts alias, description, avatar, class, agent-context written by the child's key/);
});

test("plan: the profile texts are written by the child's key once the grants are in place and it is funded; complete only then", () => {
  const recs = [rec("deploy", TxStatus.COMPLETED, 7n)];
  const named = { nameOwner: owner, nameResolver: resolver };
  // grants pending: texts blocked on the grants (and the funding)
  const p1 = planEnsSetup({ ...deployed, ...named, funded: true }, [...recs, rec("grants", TxStatus.PENDING, 8n)], cs);
  assert.deepEqual(p1.texts, { state: "blocked", missing: [...CHILD_TEXT_KEYS], waits: "the grants request" });
  assert.match(setupNote(name, p1), /profile texts \(alias, .*\) follow by the child's key after the grants request/);
  // grants done, funding held: still blocked, not complete
  const p2 = planEnsSetup({ ...finished, textsMissing: ["alias", "class"], funded: false }, recs, cs);
  assert.deepEqual(p2.texts, { state: "blocked", missing: ["alias", "class"], waits: "the child's funding" });
  assert.ok(!setupComplete(p2));
  // grants done and funded: write now (nothing to file)
  const p3 = planEnsSetup({ ...finished, textsMissing: ["alias"] }, recs, cs);
  assert.deepEqual([p3.texts?.state, stagesToRequest(p3)], ["write", []]);
  assert.ok(!setupComplete(p3));
  assert.match(setupNote(name, p3), /profile texts to write by the child's key: alias/);
});

test("plan: a grants request COMPLETED without effect is filed again", () => {
  const recs = [rec("deploy", TxStatus.COMPLETED, 7n), rec("grants", TxStatus.COMPLETED, 8n)];
  assert.deepEqual(stagesToRequest(planEnsSetup({ ...deployed, nameOwner: owner, nameResolver: resolver }, recs, cs)), ["grants"]);
});

test("plan: a name owned by someone else, or on another resolver, is a conflict the account does not touch", () => {
  const p1 = planEnsSetup({ ...deployed, nameOwner: other, nameResolver: resolver }, [], cs);
  assert.match(p1.conflict!, /owned by/);
  assert.deepEqual(stagesToRequest(p1), []);
  const p2 = planEnsSetup({ ...deployed, nameOwner: owner, nameResolver: other }, [], cs);
  assert.match(p2.conflict!, /points at resolver/);
  assert.match(setupNote(name, p2), /blocked/);
});

// ── I1: an ENS setup request is labelled from what it calls, not from its selector ──

const full = (req: ReturnType<typeof ensSetupRequest>, over: Partial<EnsRecordFull["params"]> = {}): EnsRecordFull & { txId: bigint; status: number } => ({
  txId: 9n, status: TxStatus.PENDING,
  params: { target: req.target, value: 0n, gasLimit: req.gasLimit, operationType: req.operationType, executionSelector: req.selector, executionParams: req.params, ...over },
});
const kids: SetupChild[] = [{ name, agent, account, resolver, registry, nameOwner: owner }];

test("a request that is exactly the planned setup step is planned and labelled with its stage", () => {
  for (const stage of ["deploy", "grants", "register"] as const) {
    const m = matchSetupRequest(full(ensSetupRequest(stage, cs)), kids);
    assert.deepEqual([m?.stage, m?.child, m?.planned], [stage, name, true], stage);
    assert.equal(m!.what, `${name} ENS ${stage}: ${ENS_SETUP_FUNCTIONS[stage].what}`);
  }
  // deploy: the child's identity records are read back from the request (any values, shown decoded), the rest must be the plan's
  const other = ensSetupRequest("deploy", { ...cs, texts: [["guild.generation", "9"]], datas: [] });
  assert.equal(matchSetupRequest(full(other), kids)?.planned, true);
});

test("deploy: a profile text (or any non-identity record) in the deploy is UNEXPECTED: the split is part of the plan", () => {
  const plan = ensSetupRequest("deploy", cs);
  const [, salt, init] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }], plan.params);
  const { args } = decodeFunctionData({ abi: resolverAbi, data: init as Hex });
  const [grants, calls] = args as unknown as [{ account: Address; roleBitmap: bigint }[], Hex[]];
  const withCall = (c: Hex) => encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }], [ENS_V2.resolverImpl, salt,
    encodeFunctionData({ abi: resolverAbi, functionName: "initialize", args: [grants, [...calls, c]] })]);
  const node = decodeFunctionData({ abi: resolverAbi, data: calls[0]! }).args![0] as Hex;
  for (const key of ["alias", "agent-context", "url"]) {
    const extra = encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [node, key, "x"] });
    assert.equal(matchSetupRequest(full(plan, { executionParams: withCall(extra) }), kids)?.planned, false, key);
  }
});

test("grants: a multicall that grants anything but the planned setters is UNEXPECTED, shown with its inner calls decoded", () => {
  const evil = encodeFunctionData({ abi: resolverAbi, functionName: "grantRootRoles", args: [ROLE_SET_TEXT, other] });
  const params = encodeAbiParameters([{ type: "bytes[]" }], [[evil]]);
  const r = full(ensSetupRequest("grants", cs), { executionParams: params });
  const m = matchSetupRequest(r, kids)!;
  assert.deepEqual([m.stage, m.child, m.planned], ["grants", name, false]);
  assert.match(m.what, /^UNEXPECTED: does not match the planned setup/);
  const d = decodeParams(ENS_SETUP_FUNCTIONS.grants.signature, params);
  const inner = d.args[0]!.calls!;
  assert.equal(inner[0]!.fn, "grantRootRoles(uint256,address)");
  assert.deepEqual(inner[0]!.args.map((a) => a.value.toLowerCase()), [ROLE_SET_TEXT.toString(), other]);
  // the planned setters plus one more is unexpected too
  const planned = decodeAbiParameters([{ type: "bytes[]" }], ensSetupRequest("grants", cs).params)[0];
  assert.equal(matchSetupRequest(full(ensSetupRequest("grants", cs), { executionParams: encodeAbiParameters([{ type: "bytes[]" }], [[...planned, evil]]) }), kids)?.planned, false);
});

test("register: minting the child's label to anyone but the account's owner (the account itself included), or with another resolver or roles, is UNEXPECTED", () => {
  const plan = ensSetupRequest("register", cs);
  const fn = registryAbi.find((f) => f.name === "register")!;
  const enc = (owner: Address, res: Address, roles: bigint) => encodeAbiParameters(fn.inputs, ["kid-g2", owner, "0x0000000000000000000000000000000000000000", res, roles, 2n ** 64n - 1n]);
  assert.equal(matchSetupRequest(full(plan, { executionParams: enc(other, resolver, OWNER_ROLES) }), kids)?.planned, false);
  assert.equal(matchSetupRequest(full(plan, { executionParams: enc(account, resolver, OWNER_ROLES) }), kids)?.planned, false);
  assert.equal(matchSetupRequest(full(plan, { executionParams: enc(owner, other, OWNER_ROLES) }), kids)?.planned, false);
  assert.equal(matchSetupRequest(full(plan, { executionParams: enc(owner, resolver, OWNER_ROLES | ROLE_SET_TEXT) }), kids)?.planned, false);
  assert.equal(matchSetupRequest(full(plan, { executionParams: enc(owner, resolver, OWNER_ROLES) }), kids)?.planned, true);
});

test("deploy: another implementation, an extra admin, or a call other than the child's own records is UNEXPECTED", () => {
  const plan = ensSetupRequest("deploy", cs);
  const [, salt, init] = decodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }], plan.params);
  const enc = (impl: Address, data: Hex) => encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "bytes" }], [impl, salt, data]);
  const { args } = decodeFunctionData({ abi: resolverAbi, data: init as Hex });
  const [grants, calls] = args as unknown as [{ account: Address; roleBitmap: bigint }[], Hex[]];
  const initWith = (g: typeof grants, c: Hex[]) => encodeFunctionData({ abi: resolverAbi, functionName: "initialize", args: [g, c] });
  const unplanned = (params: Hex) => matchSetupRequest(full(plan, { executionParams: params }), kids)?.planned;
  assert.equal(unplanned(enc(other, init as Hex)), false, "another implementation");
  assert.equal(unplanned(enc(ENS_V2.resolverImpl, initWith([...grants, { account: other, roleBitmap: ROLE_SET_TEXT }], calls))), false, "extra admin");
  const grant = encodeFunctionData({ abi: resolverAbi, functionName: "grantRootRoles", args: [ROLE_SET_TEXT, other] });
  assert.equal(unplanned(enc(ENS_V2.resolverImpl, initWith(grants, [...calls, grant]))), false, "a grant among the records");
  const elsewhere = encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: ["0x0565766c6c650365746800", "alias", "x"] });
  assert.equal(unplanned(enc(ENS_V2.resolverImpl, initWith(grants, [...calls, elsewhere]))), false, "a record on another name");
  assert.equal(unplanned(enc(ENS_V2.resolverImpl, initWith(grants, calls))), true, "the plan itself");
});

test("a changed gas limit, value or operation type is UNEXPECTED; an unknown child is UNEXPECTED; other selectors are not setup", () => {
  const plan = ensSetupRequest("grants", cs);
  assert.equal(matchSetupRequest(full(plan, { gasLimit: plan.gasLimit + 1n }), kids)?.planned, false);
  assert.equal(matchSetupRequest(full(plan, { value: 1n }), kids)?.planned, false);
  assert.equal(matchSetupRequest(full(plan, { operationType: ENS_SETUP_FUNCTIONS.deploy.operationType }), kids)?.planned, false);
  const orphan = matchSetupRequest(full(plan), []);
  assert.deepEqual([orphan?.stage, orphan?.child, orphan?.planned], ["grants", undefined, false]);
  assert.match(orphan!.what, /UNEXPECTED: does not match the planned setup: multicall\(bytes\[\]\) on .* is no known child's setup/);
  assert.equal(matchSetupRequest(full(plan, { executionSelector: EngineBlox.NATIVE_TRANSFER_SELECTOR as Hex }), kids), undefined);
});

test("pendingRequests carries planned, the setup match and the full decoded call (nothing clipped)", () => {
  const evil = encodeFunctionData({ abi: resolverAbi, functionName: "grantRootRoles", args: [ROLE_SET_TEXT, other] });
  const planned = { ...full(ensSetupRequest("grants", cs)), txId: 1n, releaseTime: 5n };
  const bad = { ...full(ensSetupRequest("grants", cs), { executionParams: encodeAbiParameters([{ type: "bytes[]" }], [[evil]]) }), txId: 2n, releaseTime: 5n };
  const recs = [planned, bad].map((r) => ({ ...r, params: { ...r.params, requester: account } }));
  const sigs = new Map([[ENS_SETUP_FUNCTIONS.grants.selector, ENS_SETUP_FUNCTIONS.grants.signature]]);
  const out = pendingRequests(recs, sigs, (r) => matchSetupRequest(r, kids));
  assert.deepEqual(out.map((p) => p.planned), [true, false]);
  assert.equal(out[0]!.setup?.stage, "grants");
  assert.equal(out[1]!.decoded.args[0]!.calls![0]!.fn, "grantRootRoles(uint256,address)");
  assert.equal(out[1]!.decoded.args[0]!.calls![0]!.args[1]!.value.toLowerCase(), other);
  assert.ok(formatDecoded(out[0]!.decoded).some((l) => l.includes("grantSetterRoles(bytes,address)")));
});
