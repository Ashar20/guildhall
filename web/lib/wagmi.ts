import { createConfig, http, injected } from "wagmi";
import { sepolia } from "wagmi/chains";

export const SEPOLIA_CHAIN_ID = sepolia.id; // 11155111
export const DEFAULT_SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com";
export const sepoliaRpc = () => process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL || DEFAULT_SEPOLIA_RPC;

/** Sepolia only, injected wallet only. */
export const wagmiConfig = createConfig({
  chains: [sepolia],
  connectors: [injected()],
  transports: { [sepolia.id]: http(sepoliaRpc()) },
  ssr: true,
});
