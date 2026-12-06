// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {CertRegistrar} from "../src/CertRegistrar.sol";
import {DnsNames} from "../src/ENSv2.sol";
import {MockRegistry, MockResolver} from "./mocks/ENSv2Mocks.sol";

contract CertRegistrarTest is Test {
    // DNS wire format of "certified.guildhall.eth"
    bytes constant PARENT = hex"09636572746966696564096775696c6468616c6c0365746800";
    // "alice.certified.guildhall.eth"
    bytes constant ALICE = hex"05616c69636509636572746966696564096775696c6468616c6c0365746800";
    uint256 constant MIN_SCORE = 10;
    uint256 constant MAX_VOUCHES = 3;

    MockRegistry registry;
    MockResolver resolver;
    CertRegistrar reg;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    // the voucher: preloaded as "vic", score 12, active
    uint256 vicKey = 0xA11CE5;
    address vic = vm.addr(0xA11CE5);
    bytes vicName;

    event Registered(string label, address indexed owner, string skills);
    event Vouched(string label, address indexed owner, address indexed voucher, string voucherLabel);

    function setUp() public {
        registry = new MockRegistry();
        resolver = new MockResolver();
        reg = new CertRegistrar(registry, resolver, PARENT, MIN_SCORE, MAX_VOUCHES);
        resolver.setWriter(address(reg));
        // vic holds "vic" from a previous registrar: minted in the registry, records set, preloaded here
        registry.setRegistrar(address(this));
        registry.register("vic", vic, address(0), address(resolver), 0, type(uint64).max);
        registry.setRegistrar(address(reg));
        vicName = reg.dnsName("vic");
        resolver.putText(vicName, "guild.status", "active");
        resolver.putText(vicName, "guild.score", "12");
        address[] memory o = new address[](1);
        string[] memory l = new string[](1);
        (o[0], l[0]) = (vic, "vic");
        reg.preload(o, l);
        reg.seal();
    }

    function _sign(uint256 key, string memory label, address owner, uint64 expiry) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, reg.vouchDigest(label, owner, expiry));
        return abi.encodePacked(r, s, v);
    }

    function _exp() internal view returns (uint64) {
        return uint64(block.timestamp + 1 days);
    }

    /// `who` registers `label` with a fresh vouch from vic.
    function _register(address who, string memory label, string memory skills) internal {
        uint64 e = _exp();
        bytes memory sig = _sign(vicKey, label, who, e);
        vm.prank(who);
        reg.register(label, skills, e, sig);
    }

    function _expectRegisterRevert(address who, string memory label, uint64 e, bytes memory sig, bytes memory err) internal {
        vm.expectRevert(err);
        vm.prank(who);
        reg.register(label, "gas", e, sig);
    }

    function _preloadFresh() internal returns (CertRegistrar r) {
        r = new CertRegistrar(registry, resolver, PARENT, MIN_SCORE, MAX_VOUCHES);
    }

    function test_registerMintsToCallerAndWritesRecords() public {
        vm.expectEmit(true, true, true, true);
        emit Registered("alice", alice, "security,defi");
        vm.expectEmit(true, true, true, true);
        emit Vouched("alice", alice, vic, "vic");
        _register(alice, "alice", "security,defi");

        assertEq(registry.owners("alice"), alice);
        assertEq(registry.lastSubregistry(), address(0));
        assertEq(registry.lastResolver(), address(resolver));
        assertEq(registry.lastRoles(), 0, "holder gets no roles, so cannot repoint the resolver");
        assertEq(registry.lastExpiry(), type(uint64).max);

        assertEq(resolver.addrs(ALICE, 60), abi.encodePacked(alice));
        assertEq(resolver.texts(ALICE, "guild.skills"), "security,defi");
        assertEq(resolver.texts(ALICE, "guild.score"), "0");
        assertEq(resolver.texts(ALICE, "guild.status"), "active");
        assertEq(resolver.texts(ALICE, "guild.vouchedBy"), "vic");
        assertEq(reg.voucherOf(alice), vic);
        assertEq(reg.vouchesBy(vic), 1);
        assertEq(reg.certOf(alice), "alice");
    }

    function test_dnsName() public view {
        assertEq(reg.dnsName("alice"), ALICE);
    }

    function test_takenLabelReverts() public {
        _register(alice, "alice", "security");
        uint64 e = _exp();
        _expectRegisterRevert(bob, "alice", e, _sign(vicKey, "alice", bob, e), abi.encodeWithSelector(CertRegistrar.LabelTaken.selector, "alice"));
        assertEq(resolver.texts(ALICE, "guild.skills"), "security", "records of a taken name are untouched");
        assertEq(resolver.addrs(ALICE, 60), abi.encodePacked(alice));
    }

    function test_invalidLabelsRevert() public {
        // "ab--c": ENSIP-15 rejects "--" at positions 3-4, so such a name could never be read back.
        string[8] memory bad = ["al", "Alice", "a.b.c", "al ice", "alice_", "", "abcdefghijklmnopqrstuvwxyz0123456", "ab--c"];
        uint64 e = _exp();
        for (uint256 i; i < bad.length; i++) {
            _expectRegisterRevert(alice, bad[i], e, _sign(vicKey, bad[i], alice, e), abi.encodeWithSelector(CertRegistrar.InvalidLabel.selector, bad[i]));
        }
    }

    function test_validLabelEdges() public {
        string[3] memory ok = ["a-1", "abcdefghijklmnopqrstuvwxyz012345", "a--bc"]; // 32 chars, "--" elsewhere
        for (uint256 i; i < ok.length; i++) {
            _register(makeAddr(ok[i]), ok[i], "gas");
            assertEq(registry.owners(ok[i]), makeAddr(ok[i]));
        }
        assertTrue(reg.validLabel("abc--d"));
    }

    function test_secondRegisterBySameWalletReverts() public {
        _register(alice, "alice", "security");
        assertEq(reg.certOf(alice), "alice");
        uint64 e = _exp();
        _expectRegisterRevert(alice, "alice2", e, _sign(vicKey, "alice2", alice, e), abi.encodeWithSelector(CertRegistrar.WalletHasCert.selector, alice));
        assertEq(registry.owners("alice2"), address(0));
        assertEq(reg.vouchesBy(vic), 1, "a refused register spends no vouch");
    }

    function test_preloadCountsAsHavingACert() public {
        CertRegistrar r = _preloadFresh();
        address[] memory o = new address[](2);
        string[] memory l = new string[](2);
        (o[0], l[0]) = (alice, "alice");
        (o[1], l[1]) = (bob, "bobby");
        r.preload(o, l);
        assertEq(r.certOf(alice), "alice");
        assertEq(r.certOf(bob), "bobby");
        r.seal();
        uint64 e = _exp();
        (uint8 v, bytes32 rr, bytes32 ss) = vm.sign(vicKey, r.vouchDigest("fresh", alice, e));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(CertRegistrar.WalletHasCert.selector, alice));
        r.register("fresh", "gas", e, abi.encodePacked(rr, ss, v));
    }

    function test_preloadRejectsDuplicateWalletAndLengthMismatch() public {
        CertRegistrar r = _preloadFresh();
        address[] memory o = new address[](2);
        string[] memory l = new string[](2);
        (o[0], l[0]) = (alice, "alice");
        (o[1], l[1]) = (alice, "alice2");
        vm.expectRevert(abi.encodeWithSelector(CertRegistrar.WalletHasCert.selector, alice));
        r.preload(o, l);
        string[] memory one = new string[](1);
        vm.expectRevert(CertRegistrar.LengthMismatch.selector);
        r.preload(o, one);
    }

    function test_preloadAfterSealReverts() public {
        address[] memory o = new address[](1);
        string[] memory l = new string[](1);
        (o[0], l[0]) = (alice, "alice");
        vm.expectRevert(CertRegistrar.AlreadySealed.selector);
        reg.preload(o, l); // setUp sealed it
    }

    function test_preloadAfterFirstRegisterReverts() public {
        // a fresh, unsealed registrar whose own preloaded voucher vouches for bob
        CertRegistrar r = _preloadFresh();
        resolver.setWriter(address(r));
        registry.setRegistrar(address(r));
        address[] memory o = new address[](1);
        string[] memory l = new string[](1);
        (o[0], l[0]) = (vic, "vic");
        r.preload(o, l);
        uint64 e = _exp();
        (uint8 v, bytes32 rr, bytes32 ss) = vm.sign(vicKey, r.vouchDigest("bobby", bob, e));
        vm.prank(bob);
        r.register("bobby", "gas", e, abi.encodePacked(rr, ss, v));
        assertTrue(r.isSealed());
        (o[0], l[0]) = (alice, "alice");
        vm.expectRevert(CertRegistrar.AlreadySealed.selector);
        r.preload(o, l);
    }

    function test_onlyDeployerPreloadsAndSeals() public {
        CertRegistrar r = _preloadFresh();
        address[] memory o = new address[](1);
        string[] memory l = new string[](1);
        (o[0], l[0]) = (alice, "alice");
        vm.prank(alice);
        vm.expectRevert(CertRegistrar.NotDeployer.selector);
        r.preload(o, l);
        vm.prank(alice);
        vm.expectRevert(CertRegistrar.NotDeployer.selector);
        r.seal();
        assertEq(r.deployer(), address(this));
    }

    // ---- vouches ----------------------------------------------------------------------------------

    function test_missingVouchReverts() public {
        _expectRegisterRevert(alice, "alice", _exp(), "", abi.encodeWithSelector(CertRegistrar.BadVouchSig.selector));
        assertEq(registry.owners("alice"), address(0));
    }

    function test_expiredVouchReverts() public {
        uint64 e = uint64(block.timestamp + 10);
        bytes memory sig = _sign(vicKey, "alice", alice, e);
        vm.warp(e + 1);
        _expectRegisterRevert(alice, "alice", e, sig, abi.encodeWithSelector(CertRegistrar.VouchExpired.selector, e));
    }

    function test_vouchAtExactExpiryStillWorks() public {
        uint64 e = uint64(block.timestamp + 10);
        bytes memory sig = _sign(vicKey, "alice", alice, e);
        vm.warp(e);
        vm.prank(alice);
        reg.register("alice", "gas", e, sig);
        assertEq(reg.certOf(alice), "alice");
    }

    function test_forgedVouchReverts() public {
        // signed by a key with no cert
        uint64 e = _exp();
        address mallory = vm.addr(0xBAD);
        _expectRegisterRevert(alice, "alice", e, _sign(0xBAD, "alice", alice, e), abi.encodeWithSelector(CertRegistrar.VoucherHasNoCert.selector, mallory));
    }

    function test_vouchIsBoundToLabelAndOwner() public {
        uint64 e = _exp();
        bytes memory forAlice = _sign(vicKey, "alice", alice, e);
        // bob submits alice's vouch: recovers some other address, which has no cert
        vm.prank(bob);
        vm.expectRevert();
        reg.register("alice", "gas", e, forAlice);
        // alice uses it for another label
        vm.prank(alice);
        vm.expectRevert();
        reg.register("alice2", "gas", e, forAlice);
        // and with another expiry
        vm.prank(alice);
        vm.expectRevert();
        reg.register("alice", "gas", e + 1, forAlice);
        assertEq(reg.vouchesBy(vic), 0);
        vm.prank(alice);
        reg.register("alice", "gas", e, forAlice);
        assertEq(reg.voucherOf(alice), vic);
    }

    function test_highSAndBadVReverts() public {
        uint64 e = _exp();
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(vicKey, reg.vouchDigest("alice", alice, e));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory high = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        _expectRegisterRevert(alice, "alice", e, high, abi.encodeWithSelector(CertRegistrar.BadVouchSig.selector));
        _expectRegisterRevert(alice, "alice", e, abi.encodePacked(r, s, uint8(0)), abi.encodeWithSelector(CertRegistrar.BadVouchSig.selector));
        _expectRegisterRevert(alice, "alice", e, abi.encodePacked(r, s), abi.encodeWithSelector(CertRegistrar.BadVouchSig.selector));
    }

    function test_replayOfSameVouchReverts() public {
        uint64 e = _exp();
        bytes memory sig = _sign(vicKey, "alice", alice, e);
        vm.prank(alice);
        reg.register("alice", "gas", e, sig);
        _expectRegisterRevert(alice, "alice", e, sig, abi.encodeWithSelector(CertRegistrar.VouchUsed.selector));
        assertEq(reg.vouchesBy(vic), 1);
    }

    function test_voucherWithoutCertReverts() public {
        // the deployer has no special path: it holds no cert, so its vouch is refused
        uint64 e = _exp();
        uint256 deployerKey = 0xD3;
        address d = vm.addr(deployerKey);
        vm.prank(d);
        CertRegistrar r = new CertRegistrar(registry, resolver, PARENT, MIN_SCORE, MAX_VOUCHES);
        assertEq(r.deployer(), d);
        (uint8 v, bytes32 rr, bytes32 ss) = vm.sign(deployerKey, r.vouchDigest("alice", alice, e));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(CertRegistrar.VoucherHasNoCert.selector, d));
        r.register("alice", "gas", e, abi.encodePacked(rr, ss, v));
    }

    function test_voucherLowScoreReverts() public {
        resolver.putText(vicName, "guild.score", "9");
        uint64 e = _exp();
        _expectRegisterRevert(alice, "alice", e, _sign(vicKey, "alice", alice, e), abi.encodeWithSelector(CertRegistrar.VoucherScoreTooLow.selector, vic, 9, MIN_SCORE));
        resolver.putText(vicName, "guild.score", "10");
        _register(alice, "alice", "gas");
    }

    function test_voucherNonNumericScoreFailsClosed() public {
        string[6] memory bad = ["", "abc", "12a", "-5", " 12", "1.5"];
        uint64 e = _exp();
        bytes memory sig = _sign(vicKey, "alice", alice, e);
        for (uint256 i; i < bad.length; i++) {
            resolver.putText(vicName, "guild.score", bad[i]);
            _expectRegisterRevert(alice, "alice", e, sig, abi.encodeWithSelector(CertRegistrar.VoucherScoreInvalid.selector, vic, bad[i]));
        }
    }

    function test_voucherInactiveReverts() public {
        resolver.putText(vicName, "guild.status", "revoked");
        uint64 e = _exp();
        _expectRegisterRevert(alice, "alice", e, _sign(vicKey, "alice", alice, e), abi.encodeWithSelector(CertRegistrar.VoucherInactive.selector, vic, "revoked"));
        resolver.putText(vicName, "guild.status", "");
        _expectRegisterRevert(alice, "alice", e, _sign(vicKey, "alice", alice, e), abi.encodeWithSelector(CertRegistrar.VoucherInactive.selector, vic, ""));
    }

    function test_voucherWhoseLabelIsNoLongerTheirsReverts() public {
        // a preloaded holder whose label is now someone else's (or unregistered) cannot vouch
        uint256 ghostKey = 0x6057;
        address ghost = vm.addr(ghostKey);
        CertRegistrar r = _preloadFresh();
        resolver.setWriter(address(r));
        registry.setRegistrar(address(r));
        address[] memory o = new address[](1);
        string[] memory l = new string[](1);
        (o[0], l[0]) = (ghost, "ghost");
        r.preload(o, l);
        uint64 e = _exp();
        (uint8 v, bytes32 rr, bytes32 ss) = vm.sign(ghostKey, r.vouchDigest("alice", alice, e));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(CertRegistrar.VoucherNotHolder.selector, ghost, "ghost"));
        r.register("alice", "gas", e, abi.encodePacked(rr, ss, v));
    }

    function test_voucherLimit() public {
        for (uint256 i; i < MAX_VOUCHES; i++) {
            string memory label = string.concat("member", vm.toString(i));
            _register(makeAddr(label), label, "gas");
        }
        assertEq(reg.vouchesBy(vic), MAX_VOUCHES);
        uint64 e = _exp();
        _expectRegisterRevert(alice, "alice", e, _sign(vicKey, "alice", alice, e), abi.encodeWithSelector(CertRegistrar.VoucherLimitReached.selector, vic, MAX_VOUCHES));
    }

    function test_vouchedMemberCanVouchOnceScored() public {
        uint256 aliceKey = 0xA1;
        address a = vm.addr(aliceKey);
        _register(a, "alice", "gas");
        uint64 e = _exp();
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(aliceKey, reg.vouchDigest("bobby", bob, e));
        bytes memory sig = abi.encodePacked(r, s, v);
        // score 0 at registration
        _expectRegisterRevert(bob, "bobby", e, sig, abi.encodeWithSelector(CertRegistrar.VoucherScoreTooLow.selector, a, 0, MIN_SCORE));
        resolver.putText(ALICE, "guild.score", "25");
        vm.prank(bob);
        reg.register("bobby", "gas", e, sig);
        assertEq(reg.voucherOf(bob), a);
        assertEq(resolver.texts(reg.dnsName("bobby"), "guild.vouchedBy"), "alice");
    }

    function test_checkVoucherView() public {
        assertEq(reg.checkVoucher(vic), "vic");
        vm.expectRevert(abi.encodeWithSelector(CertRegistrar.VoucherHasNoCert.selector, alice));
        reg.checkVoucher(alice);
    }

    function test_namehashMatchesEns() public pure {
        assertEq(DnsNames.namehash(ALICE), vm.ensNamehash("alice.certified.guildhall.eth"));
        assertEq(DnsNames.namehash(hex"00"), bytes32(0));
    }
}
