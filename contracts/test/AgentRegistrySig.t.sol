// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {GuildEscrow} from "../src/GuildEscrow.sol";
import {AgentRegistry, FEEDBACK_TYPEHASH} from "../src/AgentRegistry.sol";
import {TestUSD} from "../src/TestUSD.sol";
import {IERC20Min} from "../src/IERC20Min.sol";

/// giveFeedbackBySig: the client or evaluator of a finished job signs EIP-712 on Sepolia; anyone
/// (the room server) submits on Tachi. Same rules as giveFeedback, with the signer as the party.
contract AgentRegistrySigTest is Test {
    uint256 constant SIG_CHAIN = 11155111;
    bytes32 constant SALT = keccak256("tachi-signet");
    bytes32 constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)");

    TestUSD usd;
    GuildEscrow escrow;
    AgentRegistry registry;

    address platform = makeAddr("platform");
    address agentOwner = makeAddr("agentOwner");
    address relayer = makeAddr("relayer"); // whoever submits: never a party
    uint256 clientKey = 0xC11E;
    uint256 leadKey = 0x1EAD;
    uint256 strangerKey = 0x5757;
    address client;
    address lead;
    uint256 agentId;
    uint64 expiry;

    event FeedbackGiven(uint256 indexed agentId, uint256 indexed jobId, address indexed from, int8 score, string uri);

    function setUp() public {
        client = vm.addr(clientKey);
        lead = vm.addr(leadKey);
        usd = new TestUSD(SIG_CHAIN, SALT);
        escrow = new GuildEscrow(IERC20Min(address(usd)), platform, 1000, 3000, address(0));
        registry = new AgentRegistry(escrow, SIG_CHAIN, SALT);
        usd.mint(client, 100e6);
        vm.prank(client);
        usd.approve(address(escrow), type(uint256).max);
        vm.prank(agentOwner);
        agentId = registry.register(bytes32(uint256(1)), "audit.agents.guildhall.eth", "security-review", "");
        expiry = uint64(block.timestamp + 1 hours);
    }

    function _job() internal returns (uint256) {
        vm.prank(client);
        return escrow.createJob(agentOwner, lead, 20e6, uint64(block.timestamp + 1 days), keccak256("room"), 500);
    }

    function _finished(bool approve) internal returns (uint256 id) {
        id = _job();
        vm.prank(lead);
        if (approve) escrow.approve(id);
        else escrow.reject(id);
    }

    function _sig(uint256 key, uint256 aId, uint256 jobId, int8 score, string memory uri, uint256 nonce, uint64 exp)
        internal
        view
        returns (bytes memory)
    {
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("AgentRegistry"), keccak256("1"), SIG_CHAIN, address(registry), SALT)
        );
        bytes32 structHash = keccak256(abi.encode(FEEDBACK_TYPEHASH, aId, jobId, score, keccak256(bytes(uri)), nonce, exp));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        return abi.encodePacked(r, s, v);
    }

    function _give(uint256 key, uint256 jobId, int8 score, string memory uri, uint256 nonce) internal {
        bytes memory sig = _sig(key, agentId, jobId, score, uri, nonce, expiry);
        vm.prank(relayer);
        registry.giveFeedbackBySig(agentId, jobId, score, uri, nonce, expiry, sig);
    }

    function test_typehashAndDomain() public view {
        assertEq(
            FEEDBACK_TYPEHASH,
            keccak256("Feedback(uint256 agentId,uint256 jobId,int8 score,bytes32 uriHash,uint256 nonce,uint64 expiry)")
        );
        assertEq(
            registry.DOMAIN_SEPARATOR(),
            keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("AgentRegistry"), keccak256("1"), SIG_CHAIN, address(registry), SALT))
        );
    }

    function test_clientSigRecordsFeedback() public {
        uint256 id = _finished(true);
        vm.expectEmit(true, true, true, true, address(registry));
        emit FeedbackGiven(agentId, id, client, 90, "guildhall:great work");
        _give(clientKey, id, 90, "guildhall:great work", 11);
        (, uint32 jobs, int64 sum) = registry.agents(agentId);
        assertEq(jobs, 1);
        assertEq(sum, 90);
        assertTrue(registry.feedbackGiven(id, client));
        assertTrue(registry.usedNonce(client, 11));
    }

    function test_evaluatorSigOnRejectedJob() public {
        uint256 id = _finished(false);
        _give(leadKey, id, -40, "", 7);
        _give(clientKey, id, -100, "", 7); // nonces are per signer
        (, uint32 jobs, int64 sum) = registry.agents(agentId);
        assertEq(jobs, 2);
        assertEq(sum, -140);
        assertTrue(registry.feedbackGiven(id, lead));
    }

    function test_revert_wrongSigner() public {
        uint256 id = _finished(true);
        bytes memory sig = _sig(strangerKey, agentId, id, 50, "", 1, expiry);
        vm.expectRevert(AgentRegistry.NotParty.selector);
        registry.giveFeedbackBySig(agentId, id, 50, "", 1, expiry, sig);
    }

    function test_revert_tamperedFieldsRecoverSomeoneElse() public {
        uint256 id = _finished(true);
        bytes memory sig = _sig(clientKey, agentId, id, 50, "note", 1, expiry);
        vm.expectRevert(AgentRegistry.NotParty.selector);
        registry.giveFeedbackBySig(agentId, id, 100, "note", 1, expiry, sig); // score changed
        vm.expectRevert(AgentRegistry.NotParty.selector);
        registry.giveFeedbackBySig(agentId, id, 50, "other", 1, expiry, sig); // uri changed
    }

    function test_revert_replayedNonce() public {
        uint256 a = _finished(true);
        uint256 b = _finished(true);
        _give(clientKey, a, 10, "", 5);
        bytes memory sig = _sig(clientKey, agentId, b, 10, "", 5, expiry);
        vm.expectRevert(AgentRegistry.NonceUsed.selector);
        registry.giveFeedbackBySig(agentId, b, 10, "", 5, expiry, sig);
    }

    function test_revert_expired() public {
        uint256 id = _finished(true);
        bytes memory sig = _sig(clientKey, agentId, id, 10, "", 1, expiry);
        vm.warp(expiry + 1);
        vm.expectRevert(AgentRegistry.Expired.selector);
        registry.giveFeedbackBySig(agentId, id, 10, "", 1, expiry, sig);
    }

    function test_revert_jobNotFinished() public {
        uint256 id = _job();
        bytes memory sig = _sig(clientKey, agentId, id, 10, "", 1, expiry);
        vm.expectRevert(AgentRegistry.JobNotFinished.selector);
        registry.giveFeedbackBySig(agentId, id, 10, "", 1, expiry, sig);
    }

    function test_revert_wrongAgent() public {
        vm.prank(makeAddr("otherOwner"));
        uint256 other = registry.register(bytes32(uint256(2)), "x.agents.guildhall.eth", "security-review", "");
        uint256 id = _finished(true);
        bytes memory sig = _sig(clientKey, other, id, 10, "", 1, expiry);
        vm.expectRevert(AgentRegistry.WrongAgent.selector);
        registry.giveFeedbackBySig(other, id, 10, "", 1, expiry, sig);
    }

    function test_revert_secondFeedbackFromSameParty() public {
        uint256 id = _finished(true);
        _give(clientKey, id, 10, "", 1);
        bytes memory sig = _sig(clientKey, agentId, id, 20, "", 2, expiry);
        vm.expectRevert(AgentRegistry.AlreadyGiven.selector);
        registry.giveFeedbackBySig(agentId, id, 20, "", 2, expiry, sig);
        // and the direct path shares the same record
        vm.prank(client);
        vm.expectRevert(AgentRegistry.AlreadyGiven.selector);
        registry.giveFeedback(agentId, id, 20, "");
    }

    function test_revert_badScore() public {
        uint256 id = _finished(true);
        bytes memory sig = _sig(clientKey, agentId, id, 101, "", 1, expiry);
        vm.expectRevert(AgentRegistry.BadScore.selector);
        registry.giveFeedbackBySig(agentId, id, 101, "", 1, expiry, sig);
        sig = _sig(clientKey, agentId, id, -101, "", 1, expiry);
        vm.expectRevert(AgentRegistry.BadScore.selector);
        registry.giveFeedbackBySig(agentId, id, -101, "", 1, expiry, sig);
    }

    function test_revert_malformedSig() public {
        uint256 id = _finished(true);
        vm.expectRevert(AgentRegistry.BadSig.selector);
        registry.giveFeedbackBySig(agentId, id, 10, "", 1, expiry, hex"1234");
        bytes memory sig = _sig(clientKey, agentId, id, 10, "", 1, expiry);
        // high-s twin of a valid signature is refused (malleability)
        bytes32 r;
        bytes32 s;
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
        }
        uint8 v = uint8(sig[64]);
        bytes32 highS = bytes32(0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141 - uint256(s));
        vm.expectRevert(AgentRegistry.BadSig.selector);
        registry.giveFeedbackBySig(agentId, id, 10, "", 1, expiry, abi.encodePacked(r, highS, v == 27 ? uint8(28) : uint8(27)));
    }

    function test_directGiveFeedbackStillWorks() public {
        uint256 id = _finished(true);
        vm.prank(lead);
        registry.giveFeedback(agentId, id, 70, "");
        (, uint32 jobs, int64 sum) = registry.agents(agentId);
        assertEq(jobs, 1);
        assertEq(sum, 70);
    }
}
