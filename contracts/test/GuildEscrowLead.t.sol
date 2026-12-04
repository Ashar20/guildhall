// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {GuildEscrow} from "../src/GuildEscrow.sol";
import {TestUSD} from "../src/TestUSD.sol";
import {IERC20Min} from "../src/IERC20Min.sol";

contract GuildEscrowLeadTest is Test {
    TestUSD usd;
    GuildEscrow escrow;

    address platform = makeAddr("platform");
    address client = makeAddr("client");
    address agentOwner = makeAddr("agentOwner");
    address evaluator = makeAddr("evaluator");
    address evaluator2 = makeAddr("evaluator2");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        usd = new TestUSD(11155111, keccak256("sepolia"));
        escrow = new GuildEscrow(IERC20Min(address(usd)), platform, 1000, 3000, address(0));
        usd.mint(client, 100e6);
        vm.prank(client);
        usd.approve(address(escrow), type(uint256).max);
    }

    function _job(uint16 leadBps) internal returns (uint256) {
        vm.prank(client);
        return escrow.createJob(agentOwner, evaluator, 20e6, uint64(block.timestamp + 1 days), bytes32(0), leadBps);
    }

    function test_approvePaysLeadFromOwnerShare() public {
        uint256 id = _job(500);
        vm.startPrank(evaluator);
        escrow.creditSteer(id, alice, 3);
        escrow.creditSteer(id, bob, 1);
        escrow.approve(id);
        vm.stopPrank();

        assertEq(usd.balanceOf(platform), 2e6);
        assertEq(usd.balanceOf(alice), 4.5e6);
        assertEq(usd.balanceOf(bob), 1.5e6);
        assertEq(usd.balanceOf(evaluator), 1e6);
        assertEq(usd.balanceOf(agentOwner), 11e6);
        assertEq(usd.balanceOf(address(escrow)), 0);
    }

    function test_rejectPaysLeadRefundsRest() public {
        uint256 id = _job(500);
        vm.prank(evaluator);
        escrow.reject(id);
        assertEq(usd.balanceOf(evaluator), 1e6);
        assertEq(usd.balanceOf(client), 80e6 + 19e6);
        assertEq(usd.balanceOf(address(escrow)), 0);
    }

    function test_refundExpiredPaysNoLead() public {
        uint256 id = _job(500);
        vm.warp(block.timestamp + 1 days);
        vm.prank(client);
        escrow.refundExpired(id);
        assertEq(usd.balanceOf(client), 100e6);
        assertEq(usd.balanceOf(evaluator), 0);
    }

    function test_setEvaluatorByClient() public {
        uint256 id = _job(500);
        vm.expectEmit(true, false, false, true);
        emit GuildEscrow.EvaluatorChanged(id, evaluator2);
        vm.prank(client);
        escrow.setEvaluator(id, evaluator2);

        vm.prank(evaluator);
        vm.expectRevert(GuildEscrow.NotEvaluator.selector);
        escrow.approve(id);

        vm.prank(evaluator2);
        escrow.approve(id);
        assertEq(usd.balanceOf(evaluator2), 1e6);
        assertEq(usd.balanceOf(evaluator), 0);
    }

    function test_revert_setEvaluatorNotClient() public {
        uint256 id = _job(500);
        vm.prank(evaluator);
        vm.expectRevert(GuildEscrow.NotClient.selector);
        escrow.setEvaluator(id, evaluator2);
    }

    function test_revert_setEvaluatorToClient() public {
        uint256 id = _job(500);
        vm.prank(client);
        vm.expectRevert(GuildEscrow.RoleConflict.selector);
        escrow.setEvaluator(id, client);
    }

    function test_revert_setEvaluatorToCreditedSteerer() public {
        uint256 id = _job(500);
        vm.prank(evaluator);
        escrow.creditSteer(id, alice, 1);
        vm.prank(client);
        vm.expectRevert(GuildEscrow.RoleConflict.selector);
        escrow.setEvaluator(id, alice);
    }

    function test_revert_setEvaluatorToAgentOwner() public {
        uint256 id = _job(500);
        vm.prank(client);
        vm.expectRevert(GuildEscrow.RoleConflict.selector);
        escrow.setEvaluator(id, agentOwner);
    }

    function test_revert_setEvaluatorClosedJob() public {
        uint256 id = _job(500);
        vm.prank(evaluator);
        escrow.approve(id);
        vm.prank(client);
        vm.expectRevert(GuildEscrow.BadStatus.selector);
        escrow.setEvaluator(id, evaluator2);
    }

    function test_revert_leadBpsTooHigh() public {
        vm.prank(client);
        vm.expectRevert(GuildEscrow.BadBps.selector);
        escrow.createJob(agentOwner, evaluator, 20e6, uint64(block.timestamp + 1 days), bytes32(0), 6001);
    }

    function test_leadBpsAtMaxOk() public {
        uint256 id = _job(6000);
        vm.prank(evaluator);
        escrow.approve(id);
        assertEq(usd.balanceOf(evaluator), 12e6);
        assertEq(usd.balanceOf(agentOwner), 6e6); // no steers: owner keeps the 30% pool
    }

    // ---------- zero-address hardening and evaluator-only actions ----------

    function test_revert_createJobZeroEvaluator() public {
        vm.prank(client);
        vm.expectRevert(GuildEscrow.ZeroAddress.selector);
        escrow.createJob(agentOwner, address(0), 20e6, uint64(block.timestamp + 1 days), bytes32(0), 500);
    }

    function test_revert_createJobZeroAgentOwner() public {
        vm.prank(client);
        vm.expectRevert(GuildEscrow.ZeroAddress.selector);
        escrow.createJob(address(0), evaluator, 20e6, uint64(block.timestamp + 1 days), bytes32(0), 500);
    }

    function test_revert_setEvaluatorZero() public {
        uint256 id = _job(500);
        vm.prank(client);
        vm.expectRevert(GuildEscrow.ZeroAddress.selector);
        escrow.setEvaluator(id, address(0));
    }

    function test_oldEvaluatorCannotCreditAfterReplacement() public {
        uint256 id = _job(500);
        vm.prank(client);
        escrow.setEvaluator(id, evaluator2);
        vm.prank(evaluator);
        vm.expectRevert(GuildEscrow.NotEvaluator.selector);
        escrow.creditSteer(id, alice, 1);
    }

    function test_revert_nonEvaluatorApproveOrReject() public {
        uint256 id = _job(500);
        vm.prank(client);
        vm.expectRevert(GuildEscrow.NotEvaluator.selector);
        escrow.approve(id);
        vm.prank(alice);
        vm.expectRevert(GuildEscrow.NotEvaluator.selector);
        escrow.reject(id);
    }
}
