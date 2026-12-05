// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {GuildEscrow} from "../src/GuildEscrow.sol";
import {GuildEscrowRelay} from "../src/GuildEscrowRelay.sol";
import {AgentRegistry} from "../src/AgentRegistry.sol";
import {TestUSD} from "../src/TestUSD.sol";
import {IERC20Min} from "../src/IERC20Min.sol";
import {
    CreateJobReq,
    PermitSig,
    CREATE_JOB_TYPEHASH,
    ACCEPT_LEAD_TYPEHASH,
    SET_EVALUATOR_TYPEHASH,
    CREDIT_TYPEHASH,
    RELEASE_TYPEHASH
} from "../src/EscrowSigs.sol";

contract GuildEscrowSigTest is Test {
    uint256 constant SIG_CHAIN = 11155111;
    bytes32 constant SALT = keccak256("tachi-signet");
    bytes32 constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)");
    bytes32 constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    bytes32 constant ROOM = keccak256("room");

    TestUSD usd;
    GuildEscrow escrow;
    GuildEscrowRelay relay;

    address platform = makeAddr("platform");
    address agentOwner = makeAddr("agentOwner");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    uint256 clientKey = 0xC11E;
    uint256 leadKey = 0x1EAD;
    uint256 lead2Key = 0x1EAD2;
    address client;
    address lead;
    address lead2;

    function setUp() public {
        usd = new TestUSD(SIG_CHAIN, SALT);
        relay = new GuildEscrowRelay(SIG_CHAIN, SALT);
        escrow = new GuildEscrow(IERC20Min(address(usd)), platform, 1000, 3000, address(relay));
        relay.init(escrow);
        client = vm.addr(clientKey);
        lead = vm.addr(leadKey);
        lead2 = vm.addr(lead2Key);
        usd.mint(client, 100e6);
    }

    // ---------- signing helpers (the TS twin is cross-checked in test_tsFixtureRecovers) ----------

    function _domain(address verifying, uint256 chainId, bytes32 salt, string memory name)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256(bytes(name)), keccak256("1"), chainId, verifying, salt));
    }

    function _sign(uint256 key, bytes32 domainSep, bytes32 structHash) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", domainSep, structHash)));
        return abi.encodePacked(r, s, v);
    }

    function _sign(uint256 key, bytes32 structHash) internal view returns (bytes memory) {
        return _sign(key, _domain(address(relay), SIG_CHAIN, SALT, "Guildhall Escrow"), structHash);
    }

    function _req(uint256 nonce) internal view returns (CreateJobReq memory) {
        return CreateJobReq({
            agentOwner: agentOwner,
            evaluator: lead,
            amount: 20e6,
            deadline: uint64(block.timestamp + 1 days),
            roomNode: ROOM,
            leadBps: 500,
            nonce: nonce,
            expiry: uint64(block.timestamp + 1 hours)
        });
    }

    function _permit(uint256 value) internal view returns (PermitSig memory p) {
        p.value = value;
        p.deadline = block.timestamp + 1 hours;
        bytes32 structHash =
            keccak256(abi.encode(PERMIT_TYPEHASH, client, address(escrow), value, usd.nonces(client), p.deadline));
        (p.v, p.r, p.s) = vm.sign(
            clientKey,
            keccak256(
                abi.encodePacked(
                    "\x19\x01", _domain(address(usd), SIG_CHAIN, SALT, "Guildhall Test USD"), structHash
                )
            )
        );
    }

    function _accept(uint256 key, address forClient, uint256 nonce, uint64 expiry) internal view returns (bytes memory) {
        return _acceptFor(key, ROOM, forClient, 500, nonce, expiry);
    }

    function _acceptFor(uint256 key, bytes32 room, address forClient, uint16 bps, uint256 nonce, uint64 expiry)
        internal
        view
        returns (bytes memory)
    {
        return _sign(key, keccak256(abi.encode(ACCEPT_LEAD_TYPEHASH, room, forClient, bps, nonce, expiry)));
    }

    function _create() internal returns (uint256) {
        CreateJobReq memory req = _req(1);
        bytes memory clientSig = _sign(clientKey, keccak256(abi.encode(CREATE_JOB_TYPEHASH, req)));
        uint64 leadExpiry = uint64(block.timestamp + 1 hours);
        return relay.createJobBySig(req, clientSig, _permit(20e6), _accept(leadKey, client, 9, leadExpiry), 9, leadExpiry);
    }

    function _creditSig(uint256 key, uint256 jobId, address steerer, uint32 points, uint256 nonce, uint64 expiry)
        internal
        view
        returns (bytes memory)
    {
        return _sign(key, keccak256(abi.encode(CREDIT_TYPEHASH, jobId, steerer, points, nonce, expiry)));
    }

    function _releaseSig(uint256 key, uint256 jobId, bool ok, uint256 nonce, uint64 expiry)
        internal
        view
        returns (bytes memory)
    {
        return _sign(key, keccak256(abi.encode(RELEASE_TYPEHASH, jobId, ok, nonce, expiry)));
    }

    // ---------- flows ----------

    function test_createJobBySigLocksFunds() public {
        uint256 id = _create();
        (address c, address o, address e, uint96 amount,, GuildEscrow.Status st,, uint16 leadBps) = escrow.jobs(id);
        assertEq(c, client);
        assertEq(o, agentOwner);
        assertEq(e, lead);
        assertEq(amount, 20e6);
        assertEq(uint8(st), uint8(GuildEscrow.Status.Open));
        assertEq(leadBps, 500);
        assertEq(relay.roomOf(id), ROOM);
        assertEq(usd.balanceOf(address(escrow)), 20e6);
        assertEq(usd.balanceOf(client), 80e6);
        assertTrue(relay.usedNonce(client, 1));
        assertTrue(relay.usedNonce(lead, 9));
    }

    function test_createJobBySigWorksWhenPermitWasFrontRun() public {
        PermitSig memory p = _permit(20e6);
        usd.permit(client, address(escrow), p.value, p.deadline, p.v, p.r, p.s); // someone submits it first
        CreateJobReq memory req = _req(1);
        bytes memory clientSig = _sign(clientKey, keccak256(abi.encode(CREATE_JOB_TYPEHASH, req)));
        uint64 leadExpiry = uint64(block.timestamp + 1 hours);
        relay.createJobBySig(req, clientSig, p, _accept(leadKey, client, 9, leadExpiry), 9, leadExpiry);
        assertEq(usd.balanceOf(address(escrow)), 20e6);
    }

    function test_revert_createJobWithoutLeadAccept() public {
        CreateJobReq memory req = _req(1);
        bytes memory clientSig = _sign(clientKey, keccak256(abi.encode(CREATE_JOB_TYPEHASH, req)));
        uint64 leadExpiry = uint64(block.timestamp + 1 hours);
        PermitSig memory p = _permit(20e6);
        // "accept" signed by someone who is not the named lead
        bytes memory notLead = _accept(lead2Key, client, 9, leadExpiry);
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.createJobBySig(req, clientSig, p, notLead, 9, leadExpiry);
        // lead accepted a different client
        bytes memory otherClient = _accept(leadKey, alice, 9, leadExpiry);
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.createJobBySig(req, clientSig, p, otherClient, 9, leadExpiry);
    }

    function test_revert_createJobAcceptForWrongRoomOrFee() public {
        CreateJobReq memory req = _req(1);
        bytes memory clientSig = _sign(clientKey, keccak256(abi.encode(CREATE_JOB_TYPEHASH, req)));
        uint64 exp = uint64(block.timestamp + 1 hours);
        PermitSig memory p = _permit(20e6);
        bytes memory wrongRoom = _acceptFor(leadKey, keccak256("other-room"), client, 500, 9, exp);
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.createJobBySig(req, clientSig, p, wrongRoom, 9, exp);
        bytes memory wrongFee = _acceptFor(leadKey, ROOM, client, 400, 9, exp);
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.createJobBySig(req, clientSig, p, wrongFee, 9, exp);
    }

    function test_revert_setEvaluatorAcceptForWrongRoomOrFee() public {
        uint256 id = _create();
        uint64 exp = uint64(block.timestamp + 1 hours);
        bytes memory clientSig =
            _sign(clientKey, keccak256(abi.encode(SET_EVALUATOR_TYPEHASH, id, lead2, uint256(5), exp)));
        bytes memory wrongRoom = _acceptFor(lead2Key, keccak256("other-room"), client, 500, 6, exp);
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.setEvaluatorBySig(id, lead2, 5, exp, clientSig, 6, exp, wrongRoom);
        bytes memory wrongFee = _acceptFor(lead2Key, ROOM, client, 600, 6, exp);
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.setEvaluatorBySig(id, lead2, 5, exp, clientSig, 6, exp, wrongFee);
    }

    function test_creditAndReleaseBySig() public {
        uint256 id = _create();
        uint64 exp = uint64(block.timestamp + 1 hours);
        relay.creditBySig(id, alice, 3, 1, exp, _creditSig(leadKey, id, alice, 3, 1, exp));
        relay.creditBySig(id, bob, 1, 2, exp, _creditSig(leadKey, id, bob, 1, 2, exp));
        relay.releaseBySig(id, true, 3, exp, _releaseSig(leadKey, id, true, 3, exp));

        // same split as GuildEscrowLeadTest.test_approvePaysLeadFromOwnerShare
        assertEq(usd.balanceOf(platform), 2e6);
        assertEq(usd.balanceOf(alice), 4.5e6);
        assertEq(usd.balanceOf(bob), 1.5e6);
        assertEq(usd.balanceOf(lead), 1e6);
        assertEq(usd.balanceOf(agentOwner), 11e6);
        assertEq(usd.balanceOf(address(escrow)), 0);
    }

    function test_rejectBySig() public {
        uint256 id = _create();
        uint64 exp = uint64(block.timestamp + 1 hours);
        relay.releaseBySig(id, false, 3, exp, _releaseSig(leadKey, id, false, 3, exp));
        assertEq(usd.balanceOf(lead), 1e6);
        assertEq(usd.balanceOf(client), 80e6 + 19e6);
        assertEq(usd.balanceOf(address(escrow)), 0);
    }

    function test_revert_releaseSignedByNonEvaluator() public {
        uint256 id = _create();
        uint64 exp = uint64(block.timestamp + 1 hours);
        bytes memory sig = _releaseSig(clientKey, id, false, 3, exp);
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.releaseBySig(id, false, 3, exp, sig);
    }

    function test_setEvaluatorBySigNeedsNewLeadAccept() public {
        uint256 id = _create();
        uint64 exp = uint64(block.timestamp + 1 hours);
        bytes memory clientSig =
            _sign(clientKey, keccak256(abi.encode(SET_EVALUATOR_TYPEHASH, id, lead2, uint256(5), exp)));

        // no accept from the new lead (old lead's accept doesn't count)
        bytes memory oldLeadAccept = _accept(leadKey, client, 6, exp);
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.setEvaluatorBySig(id, lead2, 5, exp, clientSig, 6, exp, oldLeadAccept);

        // the new lead's accept for this room, client and fee
        relay.setEvaluatorBySig(id, lead2, 5, exp, clientSig, 6, exp, _accept(lead2Key, client, 6, exp));
        (,, address e,,,,,) = escrow.jobs(id);
        assertEq(e, lead2);

        // the old lead is out, by signature and directly
        bytes memory oldCredit = _creditSig(leadKey, id, alice, 1, 7, exp);
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.creditBySig(id, alice, 1, 7, exp, oldCredit);
        vm.prank(lead);
        vm.expectRevert(GuildEscrow.NotEvaluator.selector);
        escrow.creditSteer(id, alice, 1);

        relay.releaseBySig(id, true, 8, exp, _releaseSig(lead2Key, id, true, 8, exp));
        assertEq(usd.balanceOf(lead2), 1e6);
        assertEq(usd.balanceOf(lead), 0);
    }

    function test_revert_setEvaluatorBySigNotClient() public {
        uint256 id = _create();
        uint64 exp = uint64(block.timestamp + 1 hours);
        bytes memory sig = _sign(leadKey, keccak256(abi.encode(SET_EVALUATOR_TYPEHASH, id, lead2, uint256(5), exp)));
        bytes memory acc = _accept(lead2Key, client, 6, exp);
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.setEvaluatorBySig(id, lead2, 5, exp, sig, 6, exp, acc);
    }

    function test_revert_nonceReplay() public {
        uint256 id = _create();
        uint64 exp = uint64(block.timestamp + 1 hours);
        bytes memory sig = _creditSig(leadKey, id, alice, 1, 1, exp);
        relay.creditBySig(id, alice, 1, 1, exp, sig);
        vm.expectRevert(GuildEscrowRelay.NonceUsed.selector);
        relay.creditBySig(id, alice, 1, 1, exp, sig);
        // a different message under a nonce the lead already used is also refused
        bytes memory sig2 = _releaseSig(leadKey, id, true, 9, exp); // 9 was used by the lead's accept
        vm.expectRevert(GuildEscrowRelay.NonceUsed.selector);
        relay.releaseBySig(id, true, 9, exp, sig2);
    }

    function test_revert_expired() public {
        uint256 id = _create();
        uint64 exp = uint64(block.timestamp + 1 hours);
        bytes memory sig = _creditSig(leadKey, id, alice, 1, 1, exp);
        vm.warp(uint256(exp) + 1);
        vm.expectRevert(GuildEscrowRelay.Expired.selector);
        relay.creditBySig(id, alice, 1, 1, exp, sig);
    }

    function test_revert_signatureFromWrongDomainSalt() public {
        uint256 id = _create();
        uint64 exp = uint64(block.timestamp + 1 hours);
        bytes32 structHash = keccak256(abi.encode(CREDIT_TYPEHASH, id, alice, uint32(1), uint256(1), exp));
        bytes memory sig =
            _sign(leadKey, _domain(address(relay), SIG_CHAIN, keccak256("sepolia"), "Guildhall Escrow"), structHash);
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.creditBySig(id, alice, 1, 1, exp, sig);
        // and the real block.chainid instead of the signing chain id
        sig = _sign(leadKey, _domain(address(relay), block.chainid, SALT, "Guildhall Escrow"), structHash);
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.creditBySig(id, alice, 1, 1, exp, sig);
    }

    function test_revert_malformedSignature() public {
        uint256 id = _create();
        uint64 exp = uint64(block.timestamp + 1 hours);
        bytes memory sig = _creditSig(leadKey, id, alice, 1, 1, exp);
        // high-s twin of a valid signature
        bytes32 r;
        bytes32 s;
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
        }
        uint8 v = uint8(sig[64]);
        bytes32 highS =
            bytes32(uint256(0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141) - uint256(s));
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.creditBySig(id, alice, 1, 1, exp, abi.encodePacked(r, highS, v == 27 ? uint8(28) : uint8(27)));
        vm.expectRevert(GuildEscrowRelay.BadSig.selector);
        relay.creditBySig(id, alice, 1, 1, exp, abi.encodePacked(r, s)); // 64 bytes
    }

    // ---------- the escrow only trusts the relay ----------

    function test_revert_directCreateJobWithRelayBound() public {
        vm.startPrank(client);
        usd.approve(address(escrow), type(uint256).max);
        vm.expectRevert(GuildEscrow.NotRelay.selector);
        escrow.createJob(agentOwner, lead, 20e6, uint64(block.timestamp + 1 days), ROOM, 500);
        vm.stopPrank();
    }

    function test_revert_directSetEvaluatorWithRelayBound() public {
        uint256 id = _create();
        vm.prank(client);
        vm.expectRevert(GuildEscrow.NotRelay.selector);
        escrow.setEvaluator(id, lead2);
    }

    function test_appendedSignerIgnoredUnlessFromRelay() public {
        uint256 id = _create();
        // a stranger appends the lead's address to creditSteer calldata: still the stranger
        (bool ok, bytes memory ret) = address(escrow).call(
            abi.encodePacked(abi.encodeCall(GuildEscrow.creditSteer, (id, alice, 1)), lead)
        );
        assertFalse(ok);
        assertEq(bytes4(ret), GuildEscrow.NotEvaluator.selector);
    }

    function test_revert_relayInitOnceByDeployerForItsEscrow() public {
        GuildEscrowRelay r = new GuildEscrowRelay(SIG_CHAIN, SALT);
        GuildEscrow e = new GuildEscrow(IERC20Min(address(usd)), platform, 1000, 3000, address(r));
        vm.prank(alice);
        vm.expectRevert(GuildEscrowRelay.NotDeployer.selector);
        r.init(e);
        r.init(e);
        assertEq(address(r.escrow()), address(e));
        assertEq(address(r.token()), address(usd));
        vm.expectRevert(GuildEscrowRelay.NotDeployer.selector);
        r.init(e);
    }

    // ---------- cross-check against viem (packages/steer/test/escrow.test.ts) ----------

    address constant FX_TOKEN = 0x00000000000000000000000000000000000000A5;
    address constant FX_ESCROW = 0x00000000000000000000000000000000000000E4;
    address constant FX_RELAY = 0x00000000000000000000000000000000000000E5;
    address constant FX_REGISTRY = 0x00000000000000000000000000000000000000E6;
    uint64 constant FX_EXPIRY = 2_000_000_000;
    bytes32 constant FX_ROOM = 0xcccc6a1f69952b14d6e4b1070b7c9f9e2771bfcba18d4f16a4fa624745a406b7; // namehash demo.guildhall.eth
    // Printed by `npm test -w @guildhall/steer` (escrow.test.ts "fixtures for the Solidity cross-check").
    bytes constant FX_CREATE_JOB =
        hex"cc9cb3739b31228d55c70586ad61c59009e445e1162fc0ffe700568387e902a47d9c5c573cb2ae7f03a8f1f57ed7c6462c53a87512bb26083fb7b927614d9b531c";
    bytes constant FX_ACCEPT_LEAD =
        hex"0530f4978859a5ff4da1df57abd5cba98b53c11f17893da52572660621f355604324c0a5e193c25ffcc5ccfad93cfc075fee9ca0d9ce2aa630c0d3571eb6e3551b";
    bytes constant FX_CREDIT =
        hex"d4c162533b315bf1c0e9b8f7b9fe4908a336fd7594407fe28aeb468369d2746f59f333bed06d60001cb318db44670837c9d605d8706e3c8d0cdde9bb6304c5681c";
    bytes constant FX_SET_EVALUATOR =
        hex"8fbd408b8057da38c3df3ca54efebef8f4c3af49ab87adc67f5412bd3247fc3e26d7fb9140d01523cf246473a83ce6162e994bfc84b22e90d75edf7a601895ad1b";
    bytes constant FX_ACCEPT_LEAD3 =
        hex"e609c80dfd4e0e92ac3eff824454860812ce63327d7bbe02f1c73eab72a1edf7176c79ccb5840c7e46ef0e8b2f690b0acea02a4e0f9d39fd6d7167ca5a8bd6811c";
    bytes constant FX_RELEASE =
        hex"6e3fedc2ae0735b82b40b48df937de64230a3caf9d5072318014aec87fee13234da7e1310c2d040ffe691699521d4792ccfc1812a316e6716a7ec8ee7200259d1b";
    bytes constant FX_CLIENT_FEEDBACK =
        hex"d7bdce4bb8426ab17cca731e126daf0c109d56574a2a9a36539436f9f11cfe123c349ccf863b86340b9cdf11a6cd1c16eaa127b4af072f5018e8d62406bf81cb1c";
    bytes constant FX_LEAD_FEEDBACK =
        hex"8b288deaecbe0980daefd8490a4137e6d073ca9d58db1d7284499c147d7a198d01a809af5a775ad7fa62b8d8f6995ffec252b180624cb2fe4c1055df795e7a901c";
    uint8 constant FX_PERMIT_V = 28;
    bytes32 constant FX_PERMIT_R = 0x8600900852e661c8d12e088975cebf3c3d35990dba3cc3d4114429cbacbfa1a3;
    bytes32 constant FX_PERMIT_S = 0x04277b1e56610755ff83beb701c5ed8cc0a5ff7da35469aeb56d9a97e0ea8470;

    function test_tsFixtureRecovers() public {
        deployCodeTo("TestUSD.sol:TestUSD", abi.encode(SIG_CHAIN, SALT), FX_TOKEN);
        deployCodeTo("GuildEscrowRelay.sol:GuildEscrowRelay", abi.encode(SIG_CHAIN, SALT), FX_RELAY);
        deployCodeTo(
            "GuildEscrow.sol:GuildEscrow", abi.encode(FX_TOKEN, platform, uint16(1000), uint16(3000), FX_RELAY), FX_ESCROW
        );
        GuildEscrowRelay(FX_RELAY).init(GuildEscrow(FX_ESCROW));

        address fxClient = vm.addr(uint256(0x0101010101010101010101010101010101010101010101010101010101010101));
        address fxLead = vm.addr(uint256(0x0202020202020202020202020202020202020202020202020202020202020202));
        assertEq(fxClient, 0x1a642f0E3c3aF545E7AcBD38b07251B3990914F1); // viem privateKeyToAccount("0x01…01")
        assertEq(fxLead, 0x5050A4F4b3f9338C3472dcC01A87C76A144b3c9c);
        TestUSD(FX_TOKEN).mint(fxClient, 20e6);

        CreateJobReq memory req = CreateJobReq({
            agentOwner: address(0x1234),
            evaluator: fxLead,
            amount: 20e6,
            deadline: FX_EXPIRY,
            roomNode: FX_ROOM,
            leadBps: 500,
            nonce: 1,
            expiry: FX_EXPIRY
        });
        PermitSig memory p = PermitSig({value: 20e6, deadline: FX_EXPIRY, v: FX_PERMIT_V, r: FX_PERMIT_R, s: FX_PERMIT_S});
        uint256 id = GuildEscrowRelay(FX_RELAY).createJobBySig(req, FX_CREATE_JOB, p, FX_ACCEPT_LEAD, 7, FX_EXPIRY);

        (address c,, address e,,,,,) = GuildEscrow(FX_ESCROW).jobs(id);
        assertEq(c, fxClient, "CreateJob signer");
        assertEq(e, fxLead);
        assertEq(TestUSD(FX_TOKEN).nonces(fxClient), 1, "viem permit accepted by TestUSD");
        assertEq(TestUSD(FX_TOKEN).balanceOf(FX_ESCROW), 20e6);

        GuildEscrowRelay(FX_RELAY).creditBySig(id, address(0x5678), 3, 2, FX_EXPIRY, FX_CREDIT);
        assertEq(GuildEscrow(FX_ESCROW).pointsOf(id, address(0x5678)), 3, "Credit signer");

        // client replaces the lead with lead3 (who accepts), lead3 releases
        address fxLead3 = vm.addr(uint256(0x0303030303030303030303030303030303030303030303030303030303030303));
        assertEq(fxLead3, 0x3325a78425F17a7E487Eb5666b2bFd93aBb06c70);
        GuildEscrowRelay(FX_RELAY).setEvaluatorBySig(
            id, fxLead3, 3, FX_EXPIRY, FX_SET_EVALUATOR, 8, FX_EXPIRY, FX_ACCEPT_LEAD3
        );
        (,, e,,,,,) = GuildEscrow(FX_ESCROW).jobs(id);
        assertEq(e, fxLead3, "SetEvaluator + AcceptLead signers");
        GuildEscrowRelay(FX_RELAY).releaseBySig(id, true, 4, FX_EXPIRY, FX_RELEASE);
        GuildEscrow.Status st;
        (,,,,, st,,) = GuildEscrow(FX_ESCROW).jobs(id);
        assertEq(uint8(st), uint8(GuildEscrow.Status.Approved), "Release signer");
        assertEq(TestUSD(FX_TOKEN).balanceOf(fxLead3), 1e6);

        // the client and lead3 rate agent #1 (owned by the job's agentOwner) on the registry
        deployCodeTo("AgentRegistry.sol:AgentRegistry", abi.encode(FX_ESCROW, SIG_CHAIN, SALT), FX_REGISTRY);
        vm.prank(address(0x1234));
        uint256 agentId = AgentRegistry(FX_REGISTRY).register(bytes32(0), "a.eth", "security-review", "");
        assertEq(agentId, 1);
        AgentRegistry(FX_REGISTRY).giveFeedbackBySig(1, id, 90, "guildhall:clean report", 5, FX_EXPIRY, FX_CLIENT_FEEDBACK);
        AgentRegistry(FX_REGISTRY).giveFeedbackBySig(1, id, -20, "", 9, FX_EXPIRY, FX_LEAD_FEEDBACK);
        (, uint32 n, int64 sum) = AgentRegistry(FX_REGISTRY).agents(1);
        assertEq(n, 2, "Feedback signers");
        assertEq(sum, 70);
        assertTrue(AgentRegistry(FX_REGISTRY).feedbackGiven(id, fxLead3));
    }

    // ---------- Tachi: 1,000,000 gas per transaction, deploy included ----------

    function _assertUnderCap(string memory what, uint256 gasUsed, uint256 initcodeLen) internal {
        uint256 total = gasUsed + 21_000 + 16 * initcodeLen;
        emit log_named_uint(string.concat(what, " deploy gas (create)"), gasUsed);
        emit log_named_uint(string.concat(what, " deploy gas (+intrinsic +calldata)"), total);
        assertLt(total, 1_000_000, what);
    }

    /// @dev Meaningful only with the bytecode Tachi gets: FOUNDRY_PROFILE=tachi (via_ir, runs 1, no metadata).
    function test_deployGasUnderTachiCap() public {
        if (keccak256(bytes(vm.envOr("FOUNDRY_PROFILE", string("default")))) != keccak256("tachi")) {
            vm.skip(true, "deploy gas is only checked on the Tachi build: FOUNDRY_PROFILE=tachi forge test --mt test_deployGasUnderTachiCap");
        }
        uint256 g = gasleft();
        TestUSD u = new TestUSD(SIG_CHAIN, SALT);
        uint256 used = g - gasleft();
        _assertUnderCap("TestUSD", used, type(TestUSD).creationCode.length + 64);

        g = gasleft();
        GuildEscrowRelay r = new GuildEscrowRelay(SIG_CHAIN, SALT);
        used = g - gasleft();
        _assertUnderCap("GuildEscrowRelay", used, type(GuildEscrowRelay).creationCode.length + 64);

        g = gasleft();
        GuildEscrow e = new GuildEscrow(IERC20Min(address(u)), platform, 1000, 3000, address(r));
        used = g - gasleft();
        _assertUnderCap("GuildEscrow", used, type(GuildEscrow).creationCode.length + 160);

        // binding the relay is its own (small) transaction
        g = gasleft();
        r.init(e);
        used = g - gasleft();
        emit log_named_uint("GuildEscrowRelay.init gas", used);
        assertLt(used + 21_000 + 16 * 36, 1_000_000);

        g = gasleft();
        new AgentRegistry(e, SIG_CHAIN, SALT);
        used = g - gasleft();
        _assertUnderCap("AgentRegistry", used, type(AgentRegistry).creationCode.length + 96);
    }
}
