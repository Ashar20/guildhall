/**
 * Signed steering messages.
 *
 * Every steer a certified expert sends is an EIP-712 signature over the room, the job,
 * a hash of the text, a nonce and an expiry. The server checks the signature AND the
 * signer's ENS role on every single message, so a stolen session can't replay old steers
 * and a revoked steerer stops working immediately.
 */
import {
  keccak256,
  recoverTypedDataAddress,
  toHex,
  type Address,
  type Hex,
  type TypedDataDomain,
} from "viem";

export const STEER_DOMAIN = (chainId: number): TypedDataDomain => ({
  name: "Guildhall",
  version: "1",
  chainId,
});

export const STEER_TYPES = {
  Steer: [
    { name: "room", type: "string" },   // ENS name of the room, e.g. "demo.guildhall.eth"
    { name: "jobId", type: "uint256" },
    { name: "textHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "expiry", type: "uint64" },  // unix seconds
  ],
} as const;

export type SteerMessage = {
  room: string;
  jobId: bigint;
  textHash: Hex;
  nonce: bigint;
  expiry: bigint;
};

export type SignedSteer = {
  message: SteerMessage;
  text: string;
  signature: Hex;
  /** The ENS certification name the sender claims, e.g. "alice.certified.guildhall.eth" */
  certName: string;
};

export const hashSteerText = (text: string): Hex => keccak256(toHex(text));

export function buildSteer(room: string, jobId: bigint, text: string, nonce: bigint, ttlSeconds = 120): SteerMessage {
  return {
    room,
    jobId,
    textHash: hashSteerText(text),
    nonce,
    expiry: BigInt(Math.floor(Date.now() / 1000) + ttlSeconds),
  };
}

/** Signed messages may not expire further ahead than this: nonces live in memory, so a long-lived
 * signature could be replayed after a server restart. */
export const MAX_EXPIRY_SECONDS = 600n;

export type SteerCheck =
  | { ok: true; signer: Address }
  | { ok: false; reason: "bad-text-hash" | "expired" | "expiry too far" | "replayed" | "wrong-room" | "bad-signature" };

/**
 * Verifies signature, text hash, expiry, room and nonce (replay protection).
 * `seenNonce` must atomically record (signer, nonce) and return true if it was already seen.
 */
export async function verifySteer(
  s: SignedSteer,
  opts: { chainId: number; room: string; seenNonce: (signer: Address, nonce: bigint) => boolean; now?: number },
): Promise<SteerCheck> {
  const now = BigInt(Math.floor(opts.now ?? Date.now() / 1000));
  if (s.message.room !== opts.room) return { ok: false, reason: "wrong-room" };
  if (hashSteerText(s.text) !== s.message.textHash) return { ok: false, reason: "bad-text-hash" };
  if (s.message.expiry < now) return { ok: false, reason: "expired" };
  if (s.message.expiry > now + MAX_EXPIRY_SECONDS) return { ok: false, reason: "expiry too far" };

  let signer: Address;
  try {
    signer = await recoverTypedDataAddress({
      domain: STEER_DOMAIN(opts.chainId),
      types: STEER_TYPES,
      primaryType: "Steer",
      message: s.message,
      signature: s.signature,
    });
  } catch {
    return { ok: false, reason: "bad-signature" };
  }
  if (opts.seenNonce(signer, s.message.nonce)) return { ok: false, reason: "replayed" };
  return { ok: true, signer };
}

/** In-memory nonce store, fine for the hackathon server (one process). */
export function memoryNonceStore() {
  const seen = new Set<string>();
  return (signer: string, nonce: bigint) => {
    const k = `${signer.toLowerCase()}:${nonce}`;
    if (seen.has(k)) return true;
    seen.add(k);
    return false;
  };
}

export * from "./escrow.js";
export * from "./room.js";
export * from "./device.js";
