import { createPublicClient, http, type PublicClient } from "viem";
import { sepolia } from "viem/chains";
import { sepoliaRpc } from "./wagmi";

let client: PublicClient | undefined;

/** Browser-side Sepolia client for ENS reads (does not use @guildhall/ens's server-env `ensClient`). */
export function browserEnsClient(): PublicClient {
  return (client ??= createPublicClient({ chain: sepolia, transport: http(sepoliaRpc()) }) as PublicClient);
}
