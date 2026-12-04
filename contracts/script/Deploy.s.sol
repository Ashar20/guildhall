// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {GuildEscrow} from "../src/GuildEscrow.sol";
import {AgentRegistry} from "../src/AgentRegistry.sol";
import {TestUSD} from "../src/TestUSD.sol";
import {IERC20Min} from "../src/IERC20Min.sol";

/// Standard EVM deploy (Sepolia / local anvil):
///   forge script script/Deploy.s.sol --rpc-url $SEPOLIA_RPC_URL --broadcast
/// Tachi Signet uses its own RPC methods (getEvmNonce, sats gas), so deploy there with
/// the bytecode from `forge build` via the Tachi SDK. See README "Deploying to Tachi".
contract Deploy is Script {
    function run() external {
        address platform = vm.envAddress("PLATFORM_ADDRESS");
        vm.startBroadcast();
        TestUSD usd = new TestUSD(11155111, keccak256("sepolia"));
        GuildEscrow escrow = new GuildEscrow(IERC20Min(address(usd)), platform, 1000, 3000);
        AgentRegistry registry = new AgentRegistry(escrow);
        vm.stopBroadcast();
        console2.log("TestUSD", address(usd));
        console2.log("GuildEscrow", address(escrow));
        console2.log("AgentRegistry", address(registry));
    }
}
