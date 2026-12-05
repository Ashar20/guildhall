// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {GuildEscrow} from "../src/GuildEscrow.sol";
import {AgentRegistry} from "../src/AgentRegistry.sol";
import {TestUSD} from "../src/TestUSD.sol";
import {IERC20Min} from "../src/IERC20Min.sol";

contract GuildEscrowTest is Test {
    TestUSD usd;
    GuildEscrow escrow;
    AgentRegistry registry;

    address platform = makeAddr("platform");
    address client = makeAddr("client");
    address agentOwner = makeAddr("agentOwner");
    address evaluator = makeAddr("evaluator");
    address alice = makeAddr("alice"); // helpful certified steerer
    address bob = makeAddr("bob");     // second steerer

    function setUp() public {
        usd = new TestUSD(11155111, keccak256("sepolia"));
        escrow = new GuildEscrow(IERC20Min(address(usd)), platform, 1000, 3000, address(0)); // 10% platform, 30% steerers
        registry = new AgentRegistry(escrow, 11155111, keccak256("sepolia"));
        usd.mint(client, 100e6);
        vm.prank(client);
        usd.approve(address(escrow), type(uint256).max);
    }

    function _job(uint96 amount) internal returns (uint256) {
        vm.prank(client);
        return escrow.createJob(agentOwner, evaluator, amount, uint64(block.timestamp + 1 days), keccak256("demo.guildhall.eth"), 0);
    }

    function test_approveSplitsByPoints() public {
        uint256 id = _job(20e6);
        vm.startPrank(evaluator);
        escrow.creditSteer(id, alice, 3);
        escrow.creditSteer(id, bob, 1);
        escrow.approve(id);
        vm.stopPrank();

        assertEq(usd.balanceOf(platform), 2e6);       // 10%
        assertEq(usd.balanceOf(alice), 4.5e6);        // 30% * 3/4
        assertEq(usd.balanceOf(bob), 1.5e6);          // 30% * 1/4
        assertEq(usd.balanceOf(agentOwner), 12e6);    // the rest
        assertEq(usd.balanceOf(address(escrow)), 0);
    }

    function test_noSteersMeansAgentGetsPool() public {
        uint256 id = _job(20e6);
        vm.prank(evaluator);
        escrow.approve(id);
        assertEq(usd.balanceOf(agentOwner), 18e6);
    }

    function test_rejectRefundsClient() public {
        uint256 id = _job(20e6);
        vm.prank(evaluator);
        escrow.reject(id);
        assertEq(usd.balanceOf(client), 100e6);
    }

    // ---- the "rejected action" moments for the demo ----

    function test_revert_nonEvaluatorCannotRelease() public {
        uint256 id = _job(20e6);
        vm.prank(alice);
        vm.expectRevert(GuildEscrow.NotEvaluator.selector);
        escrow.approve(id);
    }

    function test_revert_agentOwnerCannotCreditThemselves() public {
        uint256 id = _job(20e6);
        vm.prank(evaluator);
        vm.expectRevert(GuildEscrow.RoleConflict.selector);
        escrow.creditSteer(id, agentOwner, 5);
    }

    function test_revert_evaluatorCannotBeAgentOwner() public {
        vm.prank(client);
        vm.expectRevert(GuildEscrow.RoleConflict.selector);
        escrow.createJob(agentOwner, agentOwner, 20e6, uint64(block.timestamp + 1 days), bytes32(0), 0);
    }

    function test_refundAfterDeadline() public {
        uint256 id = _job(20e6);
        vm.warp(block.timestamp + 2 days);
        vm.prank(client);
        escrow.refundExpired(id);
        assertEq(usd.balanceOf(client), 100e6);
    }

    function test_anyoneCanRefundAfterDeadlineAndOnlyTheClientGetsPaid() public {
        uint256 id = _job(20e6);
        vm.prank(bob); // a stranger (e.g. the room server's relay key) before the deadline
        vm.expectRevert(GuildEscrow.NotExpired.selector);
        escrow.refundExpired(id);

        vm.warp(block.timestamp + 1 days);
        vm.prank(bob);
        escrow.refundExpired(id);
        assertEq(usd.balanceOf(client), 100e6, "the fee went back to the client");
        assertEq(usd.balanceOf(bob), 0);
        assertEq(usd.balanceOf(address(escrow)), 0);

        vm.prank(bob);
        vm.expectRevert(GuildEscrow.BadStatus.selector);
        escrow.refundExpired(id);
    }

    function test_revert_refundOfUnknownJob() public {
        vm.expectRevert(GuildEscrow.BadStatus.selector);
        escrow.refundExpired(42);
    }

    function test_revert_creditPointsOutsideOneToThree() public {
        uint256 id = _job(20e6);
        vm.startPrank(evaluator);
        vm.expectRevert(GuildEscrow.BadPoints.selector);
        escrow.creditSteer(id, alice, 0);
        vm.expectRevert(GuildEscrow.BadPoints.selector);
        escrow.creditSteer(id, alice, 4);
        escrow.creditSteer(id, alice, 3);
        vm.stopPrank();
        assertEq(escrow.pointsOf(id, alice), 3);
    }

    function test_feedbackOnlyFromParties() public {
        vm.prank(agentOwner);
        uint256 agentId = registry.register(bytes32(uint256(1)), "audit.agents.guildhall.eth", "security-review", "https://agent.example/a2a");
        uint256 id = _job(20e6);
        vm.prank(evaluator);
        escrow.approve(id);

        vm.prank(client);
        registry.giveFeedback(agentId, id, 90, "ipfs://report");

        vm.prank(alice);
        vm.expectRevert(AgentRegistry.NotParty.selector);
        registry.giveFeedback(agentId, id, -100, "ipfs://spam");
    }
}
