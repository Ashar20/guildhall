/**
 * ENSv2 write side (Sepolia). Every helper returns `{ to, data }` calldata so the same call can be
 * sent from a server key, a browser wallet or a batch. Reads stay in ./index.ts (Universal Resolver).
 *
 * Verified live by scripts/spike/ens-v2.ts; see docs/superpowers/spikes/ens-v2.md.
 *
 * Model: a name with subnames gets its own UserRegistry (a VerifiableFactory proxy). The registry that
 * holds the parent name points at it with `setSubregistry`. Subnames are `register`ed in that registry
 * (ERC1155 tokens); their records live in a PermissionedResolver (also a factory proxy), whose setters
 * take the DNS-encoded name.
 */
import {
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  labelhash,
  namehash,
  parseAbi,
  stringToHex,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { normalize, packetToBytes } from "viem/ens";
import { ensClient } from "./index.js";

export type Call = { to: Address; data: Hex };
export type Grant = { account: Address; roles: bigint };

/** DNS wire-format name, as PermissionedResolver setters and UniversalHelper expect. */
export const dnsEncode = (name: string): Hex => toHex(packetToBytes(normalize(name)));

const ADDRS = {
  factory: "0xda70306c98e97ece36f997a21368e53298572991",
  userRegistryImpl: "0x0822d199699f0a9d378617817a1439663234a126",
  resolverImpl: "0x115eb53f0c60696633855f90b138178fb40b2b2c",
  ethRegistrar: "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3",
  ethRegistry: "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4",
  universalHelper: "0xd453e5bdb62cc3bea84341b1e306319c8ffd7dfe",
  /** Accepted payment token on Sepolia; `mint(to, amount)` is open. 6 decimals. */
  mockUsdc: "0x240b0316df57887dbbe58b586508b19e633a14aa",
  /** ENSv1 ReverseRegistrar: still the primary-name write path in ENSv2 (ReverseMirror). */
  reverseRegistrar: "0xA0a1AbcDAe1a2a4A2EF8e9113Ff0e02DD81DC0C6",
} as const satisfies Record<string, Address>;

export const ENS_V2 = {
  ...ADDRS,
  /** The registry that holds `name`'s own entry (e.g. the .eth registry for "guildhall.eth"). */
  async rootRegistryOf(name: string, client: PublicClient = ensClient()): Promise<Address> {
    return client.readContract({
      address: ADDRS.universalHelper,
      abi: helperAbi,
      functionName: "findParentRegistry",
      args: [dnsEncode(name)],
    });
  },
};

// ---- roles ---------------------------------------------------------------------------------------
// Registry roles (PermissionedRegistry / UserRegistry). Admin variant of any role = role << 128n.
export const ROLE_REGISTRAR = 1n << 0n; // root only: register available labels
export const ROLE_REGISTER_RESERVED = 1n << 4n;
export const ROLE_SET_PARENT = 1n << 8n;
export const ROLE_UNREGISTER = 1n << 12n;
export const ROLE_RENEW = 1n << 16n;
export const ROLE_SET_SUBREGISTRY = 1n << 20n;
export const ROLE_SET_RESOLVER = 1n << 24n;
export const ROLE_CAN_TRANSFER_ADMIN = (1n << 28n) << 128n;
export const ROLE_UPGRADE = 1n << 124n;
// Resolver roles (PermissionedResolver). Resolver-wide via grantRootRoles; no per-name scoping.
export const ROLE_SET_ADDRESS = 1n << 0n;
export const ROLE_SET_TEXT = 1n << 4n;
export const ROLE_LINK = 1n << 28n;
/** Every role and every admin role (nibble-packed bitmap), for the operator of a registry/resolver. */
export const ALL_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111n;
export const admin = (roles: bigint) => roles << 128n;
/** What the .eth registrar gives a registrant: manage subregistry + resolver, may transfer. */
export const OWNER_ROLES =
  ROLE_SET_SUBREGISTRY | admin(ROLE_SET_SUBREGISTRY) | ROLE_SET_RESOLVER | admin(ROLE_SET_RESOLVER) | ROLE_CAN_TRANSFER_ADMIN;
export const MAX_EXPIRY = 2n ** 64n - 1n;

// ---- ABIs ----------------------------------------------------------------------------------------
export const factoryAbi = parseAbi([
  "function deployProxy(address implementation, uint256 salt, bytes data) returns (address)",
  "function predictProxyAddress(address deployer, uint256 salt) view returns (address)",
  "event ProxyDeployed(address indexed sender, address indexed proxyAddress, uint256 salt, address implementation)",
]);
export const registryAbi = parseAbi([
  "function initialize((address account, uint256 roleBitmap)[] grants)",
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
  "function setSubregistry(uint256 anyId, address registry)",
  "function setResolver(uint256 anyId, address resolver)",
  "function getSubregistry(string label) view returns (address)",
  "function getResolver(string label) view returns (address)",
  "function findOwner(string label) view returns (address)",
  "function grantRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function revokeRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)",
  "error EACUnauthorizedAccountRoles(uint256 resource, uint256 roleBitmap, address account)",
  "error LabelAlreadyRegistered(string label)",
]);
export const resolverAbi = parseAbi([
  "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
  "function setText(bytes name, string key, string value)",
  "function resolve(bytes name, bytes data) view returns (bytes)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function setData(bytes name, string key, bytes value)",
  "function grantRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function revokeRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)",
  "function grantSetterRoles(bytes setter, address account) returns (bool)",
  "function decodeSetter(bytes setter) pure returns (bytes arg, uint256 resource, uint256 roleBitmap)",
  "function hasRoles(uint256 resource, uint256 roleBitmap, address account) view returns (bool)",
  "function multicall(bytes[] data) returns (bytes[])",
  "error EACUnauthorizedAccountRoles(uint256 resource, uint256 roleBitmap, address account)",
]);
export const ethRegistrarAbi = parseAbi([
  "function isAvailable(string label) view returns (bool)",
  "function MIN_REGISTER_DURATION() view returns (uint64)",
  "function MIN_COMMITMENT_AGE() view returns (uint64)",
  "function commitmentAt(bytes32 commitment) view returns (uint64)",
  "function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)",
  "function makeCommitment(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, bytes32 referrer) pure returns (bytes32)",
  "function commit(bytes32 commitment)",
  "function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer) returns (uint256)",
]);
/** contracts/src/CertRegistrar.sol: steerer self-registration under certified.guildhall.eth. */
export const certRegistrarAbi = parseAbi([
  "function register(string label, string skills, uint64 vouchExpiry, bytes vouchSig)",
  "function validLabel(string label) pure returns (bool)",
  "event Registered(string label, address indexed owner, string skills)",
  "event Vouched(string label, address indexed owner, address indexed voucher, string voucherLabel)",
  "error InvalidLabel(string label)",
  "error LabelTaken(string label)",
  "error WalletHasCert(address owner)",
  "error NotDeployer()",
  "error AlreadySealed()",
  "error LengthMismatch()",
  "error VouchExpired(uint64 expiry)",
  "error BadVouchSig()",
  "error VouchUsed()",
  "error VoucherHasNoCert(address voucher)",
  "error VoucherNotHolder(address voucher, string label)",
  "error VoucherInactive(address voucher, string status)",
  "error VoucherScoreTooLow(address voucher, uint256 score, uint256 minScore)",
  "error VoucherScoreInvalid(address voucher, string score)",
  "error VoucherLimitReached(address voucher, uint256 maxVouches)",
  "function certOf(address owner) view returns (string)",
  "function voucherOf(address owner) view returns (address)",
  "function vouchesBy(address voucher) view returns (uint256)",
  "function vouchUsed(bytes32 structHash) view returns (bool)",
  "function checkVoucher(address voucher) view returns (string)",
  "function MIN_VOUCH_SCORE() view returns (uint256)",
  "function MAX_VOUCHES() view returns (uint256)",
  "function preload(address[] owners, string[] labels)",
  "function seal()",
  "function isSealed() view returns (bool)",
]);
/**
 * contracts/src/CertRegistrar.sol's vouch: an existing, active cert holder with guild.score >= MIN_VOUCH_SCORE
 * signs this for (label, owner); the owner then registers with it. Keep in step with VOUCH_TYPEHASH.
 */
export const VOUCH_TYPES = {
  Vouch: [
    { name: "label", type: "string" },
    { name: "owner", type: "address" },
    { name: "expiry", type: "uint64" },
  ],
} as const;
/** CertRegistrar's EIP-712 domain (chainId = the chain it is deployed on). */
export const vouchDomain = (registrar: Address, chainId: number) =>
  ({ name: "Guildhall CertRegistrar", version: "1", chainId, verifyingContract: registrar }) as const;
/** contracts/src/RoomRegistrar.sol: a client opens <slug>.rooms.guildhall.eth with its member registry and guild.* rules. */
export const roomRegistrarAbi = parseAbi([
  "function open(string slug, address memberRegistry, string[] keys, string[] values)",
  "event Opened(string slug, address indexed client, address memberRegistry)",
  "error InvalidLabel(string label)",
  "error LabelTaken(string label)",
  "error BadKey(string key)",
  "error LengthMismatch()",
  "error NoMemberRegistry()",
]);
const helperAbi = parseAbi(["function findParentRegistry(bytes name) view returns (address)"]);

// ---- factory proxies -----------------------------------------------------------------------------
/** Salt scheme from the ENS docs: keccak256(abi.encode(keccak256(tag), key, version)). */
const salt = (tag: string, keyType: "bytes32" | "address", key: Hex, version = 0n) =>
  BigInt(
    keccak256(
      encodeAbiParameters([{ type: "bytes32" }, { type: keyType }, { type: "uint256" }], [keccak256(stringToHex(tag)), key, version]),
    ),
  );
export const userRegistrySalt = (name: string, version = 0n) => salt("UserRegistry", "bytes32", namehash(normalize(name)), version);
export const resolverSalt = (owner: Address, version = 0n) => salt("OwnedResolver", "address", owner, version);
/** A room's member resolver (one per room, deployed by its client): keyed by the room's namehash. */
export const roomResolverSalt = (room: string, version = 0n) => salt("RoomResolver", "bytes32", namehash(normalize(room)), version);

const grantTuples = (grants: Grant[]) => grants.map((g) => ({ account: g.account, roleBitmap: g.roles }));

/** Deploy the UserRegistry that will hold `parent`'s subnames. Address = factory.predictProxyAddress(sender, userRegistrySalt(parent)). */
export function deploySubregistryCalldata(parent: string, grants: Grant[]): Call {
  const init = encodeFunctionData({ abi: registryAbi, functionName: "initialize", args: [grantTuples(grants)] });
  return {
    to: ENS_V2.factory,
    data: encodeFunctionData({ abi: factoryAbi, functionName: "deployProxy", args: [ENS_V2.userRegistryImpl, userRegistrySalt(parent), init] }),
  };
}

/** Deploy `owner`'s PermissionedResolver (one per account). Address = factory.predictProxyAddress(sender, resolverSalt(owner)). */
export function deployResolverCalldata(owner: Address, grants: Grant[] = [{ account: owner, roles: ALL_ROLES }]): Call {
  return deployResolverProxy(resolverSalt(owner), grants);
}

function deployResolverProxy(proxySalt: bigint, grants: Grant[]): Call {
  const init = encodeFunctionData({ abi: resolverAbi, functionName: "initialize", args: [grantTuples(grants), []] });
  return {
    to: ENS_V2.factory,
    data: encodeFunctionData({ abi: factoryAbi, functionName: "deployProxy", args: [ENS_V2.resolverImpl, proxySalt, init] }),
  };
}

/**
 * A room's member resolver: the PermissionedResolver every member name of the room points at, deployed
 * by the room's client (client = admin, every role). Whoever approves members needs ROLE_SET_ADDRESS on
 * it: the client has it; a lead gets it at hand-off and loses it at take-back, so a replaced lead can no
 * longer touch member records. Address = predictProxy(client, roomResolverSalt(room)).
 */
export function roomResolverCalldata(room: string, client: Address): Call {
  return deployResolverProxy(roomResolverSalt(room), [{ account: client, roles: ALL_ROLES }]);
}

/** Where `deployer`'s factory proxy with `salt` lands (deployed or not). */
export function predictProxy(deployer: Address, proxySalt: bigint, client: PublicClient = ensClient()): Promise<Address> {
  return client.readContract({ address: ENS_V2.factory, abi: factoryAbi, functionName: "predictProxyAddress", args: [deployer, proxySalt] });
}

/**
 * A room's member registry, deployed by the room's client: client = admin + registrar (every role and
 * its admin; it is the client's own registry), so the client mints member names and can grant or
 * revoke ROLE_REGISTRAR for a lead. Address = predictProxy(client, userRegistrySalt(room)).
 */
export function memberRegistryCalldata(room: string, client: Address): Call {
  return deploySubregistryCalldata(room, [{ account: client, roles: ALL_ROLES }]);
}

// ---- registry ------------------------------------------------------------------------------------
/**
 * Point `parent` at its UserRegistry. Sent to the registry that holds `parent`'s entry: the .eth
 * registry for a 2LD, otherwise pass `holder` (from `ENS_V2.rootRegistryOf(parent)`). The caller needs
 * ROLE_SET_SUBREGISTRY on the name or on the holder's root.
 */
export function setSubregistryCalldata(parent: string, registry: Address, holder?: Address): Call {
  const labels = normalize(parent).split(".");
  const to = holder ?? (labels.length === 2 && labels[1] === "eth" ? ENS_V2.ethRegistry : undefined);
  if (!to) throw new Error(`setSubregistryCalldata: pass the registry holding ${parent} (ENS_V2.rootRegistryOf)`);
  return {
    to,
    data: encodeFunctionData({ abi: registryAbi, functionName: "setSubregistry", args: [BigInt(labelhash(labels[0]!)), registry] }),
  };
}

/**
 * Mint `label` in `registry` to `owner`, with records served by `resolver`. Needs ROLE_REGISTRAR on
 * the registry root. Defaults: no roles for the owner (the operator keeps control, e.g. certifications),
 * no expiry. Pass `OWNER_ROLES` for names the owner should manage.
 */
export function registerSubnameCalldata(
  registry: Address,
  label: string,
  owner: Address,
  resolver: Address,
  opts: { roles?: bigint; expiry?: bigint; subregistry?: Address } = {},
): Call {
  const args = [
    normalize(label),
    owner,
    opts.subregistry ?? "0x0000000000000000000000000000000000000000",
    resolver,
    opts.roles ?? 0n,
    opts.expiry ?? MAX_EXPIRY,
  ] as const;
  return { to: registry, data: encodeFunctionData({ abi: registryAbi, functionName: "register", args }) };
}

/** Let `account` (e.g. a room lead) mint any available label in `registry`. Caller needs admin(ROLE_REGISTRAR). */
export function grantRegistrarCalldata(registry: Address, account: Address): Call {
  return { to: registry, data: encodeFunctionData({ abi: registryAbi, functionName: "grantRootRoles", args: [ROLE_REGISTRAR, account] }) };
}

export function revokeRegistrarCalldata(registry: Address, account: Address): Call {
  return { to: registry, data: encodeFunctionData({ abi: registryAbi, functionName: "revokeRootRoles", args: [ROLE_REGISTRAR, account] }) };
}

/** Revoke resolver-wide roles (e.g. a retired registrar's ROLE_SET_TEXT | ROLE_SET_ADDRESS). Caller needs their admin roles. */
export function revokeResolverRolesCalldata(resolver: Address, roles: bigint, account: Address): Call {
  return { to: resolver, data: encodeFunctionData({ abi: resolverAbi, functionName: "revokeRootRoles", args: [roles, account] }) };
}

/** Grant resolver-wide roles (e.g. ROLE_SET_TEXT | ROLE_SET_ADDRESS) to `account`. Caller needs their admin roles. */
export function grantResolverRolesCalldata(resolver: Address, roles: bigint, account: Address): Call {
  return { to: resolver, data: encodeFunctionData({ abi: resolverAbi, functionName: "grantRootRoles", args: [roles, account] }) };
}

/** CertRegistrar.register: mints `label` under the cert parent to the sender, skills comma-separated, with a Vouch for (label, sender). */
export function certRegisterCalldata(registrar: Address, label: string, skills: string, vouchExpiry: bigint, vouchSig: Hex): Call {
  return { to: registrar, data: encodeFunctionData({ abi: certRegistrarAbi, functionName: "register", args: [label, skills, vouchExpiry, vouchSig] }) };
}

/** RoomRegistrar.open: mints `slug` under the rooms parent to the sender, subregistry = `memberRegistry`, and writes `records` (guild.* keys only). */
export function roomOpenCalldata(registrar: Address, slug: string, memberRegistry: Address, records: [key: string, value: string][]): Call {
  const args = [slug, memberRegistry, records.map(([k]) => k), records.map(([, v]) => v)] as const;
  return { to: registrar, data: encodeFunctionData({ abi: roomRegistrarAbi, functionName: "open", args }) };
}

// ---- reads ---------------------------------------------------------------------------------------
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

async function entryOf(name: string, client: PublicClient) {
  const n = normalize(name);
  const registry = await ENS_V2.rootRegistryOf(n, client);
  return { registry, label: n.split(".")[0]!, missing: registry.toLowerCase() === ZERO_ADDRESS };
}

/** Holder of `name` in the registry that holds its entry (e.g. a room's client), or null if unregistered. */
export async function nameOwner(name: string, client: PublicClient = ensClient()): Promise<Address | null> {
  const { registry, label, missing } = await entryOf(name, client);
  if (missing) return null;
  const owner = await client.readContract({ address: registry, abi: registryAbi, functionName: "findOwner", args: [label] });
  return owner.toLowerCase() === ZERO_ADDRESS ? null : owner;
}

/** The resolver `name`'s entry points at (where its records are written), or null. */
export async function nameResolver(name: string, client: PublicClient = ensClient()): Promise<Address | null> {
  const { registry, label, missing } = await entryOf(name, client);
  if (missing) return null;
  const resolver = await client.readContract({ address: registry, abi: registryAbi, functionName: "getResolver", args: [label] });
  return resolver.toLowerCase() === ZERO_ADDRESS ? null : resolver;
}

/**
 * A room's member registry: the subregistry its entry points at (RoomRegistrar sets it to the
 * client's UserRegistry), or null if the room or its subregistry is missing.
 */
export async function memberRegistryOf(room: string, client: PublicClient = ensClient()): Promise<Address | null> {
  const { registry, label, missing } = await entryOf(room, client);
  if (missing) return null;
  const sub = await client.readContract({ address: registry, abi: registryAbi, functionName: "getSubregistry", args: [label] });
  return sub.toLowerCase() === ZERO_ADDRESS ? null : sub;
}

/**
 * A room's member resolver (roomResolverCalldata) once deployed: predicted from the room's holder (its
 * client) and roomResolverSalt(room). Null for a missing room and for rooms opened before room
 * resolvers existed (no code there): those keep member records in the approver's own resolver. Read
 * errors throw.
 */
export async function roomResolverOf(room: string, client: PublicClient = ensClient()): Promise<Address | null> {
  const owner = await nameOwner(room, client);
  if (!owner) return null;
  const resolver = await predictProxy(owner, roomResolverSalt(room), client);
  // errors propagate: an RPC failure must not read as "old room" (isMember would skip the resolver check)
  const code = await client.getCode({ address: resolver });
  return code && code !== "0x" ? resolver : null;
}

/**
 * Who may approve applicants (mint member names): any holder of ROLE_REGISTRAR on the room's member
 * registry. The client always (ALL_ROLES at deploy); the lead after a hand-off (grantRegistrarCalldata).
 * Read live; callers cache it ≤ 30 s.
 */
export async function canApproveMembers(room: string, account: Address, client: PublicClient = ensClient()): Promise<boolean> {
  const registry = await memberRegistryOf(room, client);
  if (!registry) return false;
  return client.readContract({ address: registry, abi: registryAbi, functionName: "hasRootRoles", args: [ROLE_REGISTRAR, account] });
}

const textAbi = parseAbi(["function text(bytes32 node, string key) view returns (string)"]);

/**
 * Read a text record straight from `resolver` (ENSIP-10 `resolve(dnsName, text(node, key))`; the
 * PermissionedResolver reverts on a bare `text(node, key)`, checked live on Sepolia). Bypasses the
 * Universal Resolver, so it reads the same contract `setTextCalldata` writes. Throws on failure.
 */
export async function readTextFrom(resolver: Address, name: string, key: string, client: PublicClient = ensClient()): Promise<string> {
  const n = normalize(name);
  const inner = encodeFunctionData({ abi: textAbi, functionName: "text", args: [namehash(n), key] });
  const out = await client.readContract({ address: resolver, abi: resolverAbi, functionName: "resolve", args: [dnsEncode(n), inner] });
  return decodeFunctionResult({ abi: textAbi, functionName: "text", data: out });
}

// ---- resolver ------------------------------------------------------------------------------------
export function setTextCalldata(resolver: Address, name: string, key: string, value: string): Call {
  return { to: resolver, data: encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: [dnsEncode(name), key, value] }) };
}

/** ETH address (coin type 60). */
export function setAddrCalldata(resolver: Address, name: string, addr: Address): Call {
  return { to: resolver, data: encodeFunctionData({ abi: resolverAbi, functionName: "setAddress", args: [dnsEncode(name), 60n, addr] }) };
}

const dataAbi = parseAbi(["function data(bytes32 node, string key) view returns (bytes)"]);

/** Read a data (bytes) record straight from `resolver`, the same ENSIP-10 path as `readTextFrom`. Throws on failure. */
export async function readDataFrom(resolver: Address, name: string, key: string, client: PublicClient = ensClient()): Promise<Hex> {
  const n = normalize(name);
  const inner = encodeFunctionData({ abi: dataAbi, functionName: "data", args: [namehash(n), key] });
  const out = await client.readContract({ address: resolver, abi: resolverAbi, functionName: "resolve", args: [dnsEncode(n), inner] });
  return decodeFunctionResult({ abi: dataAbi, functionName: "data", data: out });
}

export function setDataCalldata(resolver: Address, name: string, key: string, value: Hex): Call {
  return { to: resolver, data: encodeFunctionData({ abi: resolverAbi, functionName: "setData", args: [dnsEncode(name), key, value] }) };
}

/** Setter selector for `setText(<any name>, key, <any value>)`: name and value are left blank, only the key scopes the grant. */
export function textSetter(key: string): Hex {
  return encodeFunctionData({ abi: resolverAbi, functionName: "setText", args: ["0x", key, ""] });
}

/** Let `account` set the text record `key` on any name of this resolver (and nothing else). Caller needs the admin role. */
export function grantTextSetterCalldata(resolver: Address, key: string, account: Address): Call {
  return { to: resolver, data: encodeFunctionData({ abi: resolverAbi, functionName: "grantSetterRoles", args: [textSetter(key), account] }) };
}

/** Whether `account` holds ROLE_SET_TEXT on the per-key resource from `decodeSetter`. Does not check resolver-wide grants. */
export async function canSetText(resolver: Address, key: string, account: Address, client: PublicClient = ensClient()): Promise<boolean> {
  const [, resource] = await client.readContract({ address: resolver, abi: resolverAbi, functionName: "decodeSetter", args: [textSetter(key)] });
  return client.readContract({ address: resolver, abi: resolverAbi, functionName: "hasRoles", args: [resource, ROLE_SET_TEXT, account] });
}

/** Point `label` (in `registry`) at `resolver`. Needs ROLE_SET_RESOLVER on the entry or the registry root. */
export function setResolverCalldata(registry: Address, label: string, resolver: Address): Call {
  return {
    to: registry,
    data: encodeFunctionData({ abi: registryAbi, functionName: "setResolver", args: [BigInt(labelhash(normalize(label))), resolver] }),
  };
}
