/**
 * Signed escrow decisions (TS twin of contracts/src/EscrowSigs.sol + GuildEscrowRelay.sol).
 *
 * Users sign EIP-712 with their Sepolia wallets; the room server relays the signatures to
 * `GuildEscrowRelay` on Tachi, which recovers the signer and calls `GuildEscrow` on their behalf.
 * The server delivers but never decides.
 *
 * Domain: `verifyingContract` is the **GuildEscrowRelay** address (the contract that verifies
 * escrow signatures), not GuildEscrow. `chainId` is Sepolia (11155111, where the wallet is) even
 * for the Tachi deployment; the `salt` pins the deployment (TACHI_SALT on Tachi, SEPOLIA_SALT on
 * the Sepolia mirror). TestUSD permits use `tokenDomain` with the TestUSD address and same salt.
 *
 * Credits need two signatures over the same fields: the lead's `Credit` and the room server's
 * `CreditAttest` (its credit-attestor key, GuildEscrowRelay.attestor), which the server signs only after
 * checking the finding is proven, is the steerer's and is not yet credited. `findingId` is
 * `findingIdHash(<the server's finding id, e.g. "J12-1">)`; the relay credits each finding once.
 *
 * Agent feedback (AgentRegistry.giveFeedbackBySig) uses `registryDomain`: verifyingContract is the
 * **AgentRegistry**, same chainId and salt convention. The signer must be the finished job's client or
 * evaluator; the room server relays it.
 */
import {
  keccak256,
  parseSignature,
  recoverTypedDataAddress,
  toHex,
  type Address,
  type Hex,
  type LocalAccount,
  type WalletClient,
} from "viem";

export const TACHI_SALT: Hex = keccak256(toHex("tachi-signet"));
export const SEPOLIA_SALT: Hex = keccak256(toHex("sepolia"));
export const SEPOLIA_CHAIN_ID = 11155111;

export type EscrowDomain = {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: Address;
  salt: Hex;
};

/** @param verifyingContract the GuildEscrowRelay address. */
export const escrowDomain = (verifyingContract: Address, salt: Hex, chainId = SEPOLIA_CHAIN_ID): EscrowDomain => ({
  name: "Guildhall Escrow",
  version: "1",
  chainId,
  verifyingContract,
  salt,
});

/** @param verifyingContract the TestUSD address. */
export const tokenDomain = (verifyingContract: Address, salt: Hex, chainId = SEPOLIA_CHAIN_ID): EscrowDomain => ({
  name: "Guildhall Test USD",
  version: "1",
  chainId,
  verifyingContract,
  salt,
});

/** @param verifyingContract the AgentRegistry address (feedback signatures). */
export const registryDomain = (verifyingContract: Address, salt: Hex, chainId = SEPOLIA_CHAIN_ID): EscrowDomain => ({
  name: "AgentRegistry",
  version: "1",
  chainId,
  verifyingContract,
  salt,
});

// Field order and types must match the Solidity typehashes exactly.
export const ESCROW_TYPES = {
  CreateJob: [
    { name: "agentOwner", type: "address" },
    { name: "evaluator", type: "address" },
    { name: "amount", type: "uint96" },
    { name: "deadline", type: "uint64" },
    { name: "roomNode", type: "bytes32" },
    { name: "leadBps", type: "uint16" },
    { name: "nonce", type: "uint256" },
    { name: "expiry", type: "uint64" },
  ],
  AcceptLead: [
    { name: "roomNode", type: "bytes32" },
    { name: "client", type: "address" },
    { name: "leadBps", type: "uint16" },
    { name: "nonce", type: "uint256" },
    { name: "expiry", type: "uint64" },
  ],
  SetEvaluator: [
    { name: "jobId", type: "uint256" },
    { name: "evaluator", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "expiry", type: "uint64" },
  ],
  Credit: [
    { name: "jobId", type: "uint256" },
    { name: "steerer", type: "address" },
    { name: "points", type: "uint32" },
    { name: "findingId", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "expiry", type: "uint64" },
  ],
  /** Same fields as Credit, signed by the relay's attestor (the room server). */
  CreditAttest: [
    { name: "jobId", type: "uint256" },
    { name: "steerer", type: "address" },
    { name: "points", type: "uint32" },
    { name: "findingId", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "expiry", type: "uint64" },
  ],
  Release: [
    { name: "jobId", type: "uint256" },
    { name: "approve", type: "bool" },
    { name: "nonce", type: "uint256" },
    { name: "expiry", type: "uint64" },
  ],
} as const;

/** contracts/src/AgentRegistry.sol FEEDBACK_TYPEHASH. uriHash = keccak256(bytes(uri)); the uri itself travels beside the signature. */
export const FEEDBACK_TYPES = {
  Feedback: [
    { name: "agentId", type: "uint256" },
    { name: "jobId", type: "uint256" },
    { name: "score", type: "int8" },
    { name: "uriHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "expiry", type: "uint64" },
  ],
} as const;

export const PERMIT_TYPES = {
  Permit: [
    { name: "owner", type: "address" },
    { name: "spender", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

/** Signed by the client; the recovered signer is the client. Same fields as the Solidity struct. */
export type CreateJobReq = {
  agentOwner: Address;
  evaluator: Address;
  amount: bigint;
  deadline: bigint;
  roomNode: Hex;
  leadBps: number;
  nonce: bigint;
  expiry: bigint;
};
/** Signed by the lead (and by a replacement lead) for the job's room, client and fee. */
export type AcceptLead = { roomNode: Hex; client: Address; leadBps: number; nonce: bigint; expiry: bigint };
/** Signed by the client. */
export type SetEvaluator = { jobId: bigint; evaluator: Address; nonce: bigint; expiry: bigint };
/** Signed by the evaluator, and (as CreditAttest, same fields) by the relay's attestor. findingId = findingIdHash(id). */
export type Credit = { jobId: bigint; steerer: Address; points: number; findingId: Hex; nonce: bigint; expiry: bigint };

/** keccak256 of the room server's finding id string (e.g. "J12-1"): the Credit's `findingId`. */
export const findingIdHash = (id: string): Hex => keccak256(toHex(id));
/** Signed by the evaluator; approve = false rejects. */
export type Release = { jobId: bigint; approve: boolean; nonce: bigint; expiry: bigint };

/** Signed by the client or evaluator of a finished job; score -100..100 (the registry's rule). */
export type Feedback = { agentId: bigint; jobId: bigint; score: number; uriHash: Hex; nonce: bigint; expiry: bigint };

/** Longest feedback note (uri) the app sends: it is calldata and an event string on Tachi. */
export const MAX_FEEDBACK_URI = 280;
export const hashFeedbackUri = (uri: string): Hex => keccak256(toHex(uri));

/** The Feedback message for (agent, job, score, uri). Throws on a score outside -100..100 or a too-long uri. */
export function buildFeedback(o: { agentId: bigint; jobId: bigint; score: number; uri: string; nonce: bigint; expiry: bigint }): Feedback {
  if (!Number.isInteger(o.score) || o.score < -100 || o.score > 100) throw new Error(`feedback score must be an integer in -100..100 (got ${o.score})`);
  if (o.uri.length > MAX_FEEDBACK_URI) throw new Error(`feedback uri is longer than ${MAX_FEEDBACK_URI} characters`);
  return { agentId: o.agentId, jobId: o.jobId, score: o.score, uriHash: hashFeedbackUri(o.uri), nonce: o.nonce, expiry: o.expiry };
}

/** EIP-2612 permit split for `createJobBySig` (same fields as the Solidity struct). */
export type PermitSig = { value: bigint; deadline: bigint; v: number; r: Hex; s: Hex };
export type Permit = { owner: Address; spender: Address; value: bigint; nonce: bigint; deadline: bigint };

type Signer = WalletClient | LocalAccount;
type Types = typeof ESCROW_TYPES & typeof PERMIT_TYPES & typeof FEEDBACK_TYPES;
type Primary = keyof Types;
const ALL_TYPES: Types = { ...ESCROW_TYPES, ...PERMIT_TYPES, ...FEEDBACK_TYPES };

function sign(signer: Signer, domain: EscrowDomain, primaryType: Primary, message: Record<string, unknown>): Promise<Hex> {
  const args = { domain, types: { [primaryType]: ALL_TYPES[primaryType] }, primaryType, message } as never;
  if (signer.type === "local") return (signer as LocalAccount).signTypedData(args);
  const client = signer as WalletClient;
  if (!client.account) throw new Error("wallet client has no account");
  return client.signTypedData({ ...(args as object), account: client.account } as never);
}

function recover(domain: EscrowDomain, primaryType: Primary, message: Record<string, unknown>, signature: Hex) {
  return recoverTypedDataAddress({
    domain,
    types: { [primaryType]: ALL_TYPES[primaryType] },
    primaryType,
    message,
    signature,
  } as never);
}

export const signCreateJob = (s: Signer, d: EscrowDomain, m: CreateJobReq) => sign(s, d, "CreateJob", m);
export const signAcceptLead = (s: Signer, d: EscrowDomain, m: AcceptLead) => sign(s, d, "AcceptLead", m);
export const signSetEvaluator = (s: Signer, d: EscrowDomain, m: SetEvaluator) => sign(s, d, "SetEvaluator", m);
export const signCredit = (s: Signer, d: EscrowDomain, m: Credit) => sign(s, d, "Credit", m);
/** The room server's attestation for a lead's Credit (same message). */
export const signCreditAttest = (s: Signer, d: EscrowDomain, m: Credit) => sign(s, d, "CreditAttest", m);
export const signRelease = (s: Signer, d: EscrowDomain, m: Release) => sign(s, d, "Release", m);
/** Domain from `registryDomain`. */
export const signFeedback = (s: Signer, d: EscrowDomain, m: Feedback) => sign(s, d, "Feedback", m);

/** Signs a TestUSD permit (domain from `tokenDomain`) and splits it for `createJobBySig`. */
export async function signPermit(s: Signer, d: EscrowDomain, m: Permit): Promise<PermitSig> {
  const { r, s: sv, v, yParity } = parseSignature(await sign(s, d, "Permit", m));
  return { value: m.value, deadline: m.deadline, v: Number(v ?? BigInt(yParity + 27)), r, s: sv };
}

export const recoverCreateJob = (d: EscrowDomain, m: CreateJobReq, sig: Hex) => recover(d, "CreateJob", m, sig);
export const recoverAcceptLead = (d: EscrowDomain, m: AcceptLead, sig: Hex) => recover(d, "AcceptLead", m, sig);
export const recoverSetEvaluator = (d: EscrowDomain, m: SetEvaluator, sig: Hex) => recover(d, "SetEvaluator", m, sig);
export const recoverCredit = (d: EscrowDomain, m: Credit, sig: Hex) => recover(d, "Credit", m, sig);
export const recoverCreditAttest = (d: EscrowDomain, m: Credit, sig: Hex) => recover(d, "CreditAttest", m, sig);
export const recoverRelease = (d: EscrowDomain, m: Release, sig: Hex) => recover(d, "Release", m, sig);
export const recoverFeedback = (d: EscrowDomain, m: Feedback, sig: Hex) => recover(d, "Feedback", m, sig);
