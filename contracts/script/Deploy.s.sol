// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {GuildEscrow} from "../src/GuildEscrow.sol";
import {GuildEscrowRelay} from "../src/GuildEscrowRelay.sol";
import {AgentRegistry} from "../src/AgentRegistry.sol";
import {TestUSD} from "../src/TestUSD.sol";
import {IERC20Min} from "../src/IERC20Min.sol";

/// Standard EVM deploy (Sepolia / local anvil):
///   forge script script/Deploy.s.sol --rpc-url $SEPOLIA_RPC_URL --broadcast
/// Tachi Signet uses its own RPC methods (getEvmNonce, sats gas), so deploy there with
/// the bytecode from `FOUNDRY_PROFILE=tachi forge build` (out-tachi/, fits the 1M gas cap) via the Tachi SDK, in the same order (relay, escrow, relay.init,
/// registry) with SIG_CHAIN_ID=11155111 DOMAIN_SALT_NAME=tachi-signet. See README "Deploying".
/// Env: PLATFORM_ADDRESS; SIG_CHAIN_ID (default 11155111, Sepolia: where users' wallets sign);
///      DOMAIN_SALT_NAME (default "sepolia"; the EIP-712 salt is keccak256 of it);
///      CREDIT_ATTESTOR_ADDRESS (the room server's credit-attestor, address of CREDIT_ATTESTOR_KEY).
contract Deploy is Script {
    function run() external {
        address platform = vm.envAddress("PLATFORM_ADDRESS");
        uint256 sigChainId = vm.envOr("SIG_CHAIN_ID", uint256(11155111));
        bytes32 salt = keccak256(bytes(vm.envOr("DOMAIN_SALT_NAME", string("sepolia"))));
        address attestor = vm.envAddress("CREDIT_ATTESTOR_ADDRESS");
        vm.startBroadcast();
        TestUSD usd = new TestUSD(sigChainId, salt);
        GuildEscrowRelay relay = new GuildEscrowRelay(sigChainId, salt, attestor);
        GuildEscrow escrow = new GuildEscrow(IERC20Min(address(usd)), platform, 1000, 3000, address(relay));
        require(escrow.relay() == address(relay), "relay");
        relay.init(escrow);
        AgentRegistry registry = new AgentRegistry(escrow, sigChainId, salt);
        vm.stopBroadcast();
        console2.log("TestUSD", address(usd));
        console2.log("GuildEscrowRelay (EIP-712 verifyingContract)", address(relay));
        console2.log("GuildEscrow", address(escrow));
        console2.log("AgentRegistry", address(registry));
    }
}
