import { vi } from "vitest";
import { bytesToHex, concat, hexToBytes, type Hex } from "viem";
import { scriptedAuthenticator } from "@guildhall/steer";

const SPKI_PREFIX = hexToBytes("0x3059301306072a8648ce3d020106082a8648ce3d030107034200");
const ab = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

/** navigator.credentials backed by the scripted software authenticator (the Task 3 test helper). */
export function stubPasskeys(opts: { privateKey: Hex; rpId: string; origin: string; synced: boolean; credentialId?: Uint8Array }) {
  const auth = scriptedAuthenticator(opts.privateKey, opts);
  const rawId = opts.credentialId ?? Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const creds = {
    create: vi.fn(async (_o: unknown) => ({
      rawId: ab(rawId),
      response: {
        getPublicKey: () => ab(concat([SPKI_PREFIX, hexToBytes(auth.publicKey)])),
        // flags byte at offset 32: UP|UV, plus BE|BS when synced
        getAuthenticatorData: () => ab(Uint8Array.from([...new Array(32).fill(0), 0x05 | (opts.synced ? 0x18 : 0), 0, 0, 0, 0])),
      },
    })),
    get: vi.fn(async (o: { publicKey: { challenge: Uint8Array } }) => {
      const a = auth.assert(o.publicKey.challenge);
      return {
        rawId: ab(rawId),
        response: {
          authenticatorData: ab(hexToBytes(a.authenticatorData)),
          clientDataJSON: ab(new TextEncoder().encode(a.clientDataJSON)),
          signature: ab(hexToBytes(a.signature)),
        },
      };
    }),
  };
  vi.stubGlobal("navigator", { ...navigator, credentials: creds });
  return { auth, creds, credentialId: Buffer.from(rawId).toString("base64url"), publicKey: auth.publicKey, hex: bytesToHex };
}
