// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {CertRegistrar} from "../src/CertRegistrar.sol";
import {MockRegistry, MockResolver} from "./mocks/ENSv2Mocks.sol";

contract CertRegistrarTest is Test {
    // DNS wire format of "certified.guildhall.eth"
    bytes constant PARENT = hex"09636572746966696564096775696c6468616c6c0365746800";
    // "alice.certified.guildhall.eth"
    bytes constant ALICE = hex"05616c69636509636572746966696564096775696c6468616c6c0365746800";

    MockRegistry registry;
    MockResolver resolver;
    CertRegistrar reg;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    event Registered(string label, address indexed owner, string skills);

    function setUp() public {
        registry = new MockRegistry();
        resolver = new MockResolver();
        reg = new CertRegistrar(registry, resolver, PARENT);
        registry.setRegistrar(address(reg));
        resolver.setWriter(address(reg));
    }

    function test_registerMintsToCallerAndWritesRecords() public {
        vm.expectEmit(true, true, true, true);
        emit Registered("alice", alice, "security,defi");
        vm.prank(alice);
        reg.register("alice", "security,defi");

        assertEq(registry.owners("alice"), alice);
        assertEq(registry.lastSubregistry(), address(0));
        assertEq(registry.lastResolver(), address(resolver));
        assertEq(registry.lastRoles(), 0, "holder gets no roles, so cannot repoint the resolver");
        assertEq(registry.lastExpiry(), type(uint64).max);

        assertEq(resolver.addrs(ALICE, 60), abi.encodePacked(alice));
        assertEq(resolver.texts(ALICE, "guild.skills"), "security,defi");
        assertEq(resolver.texts(ALICE, "guild.score"), "0");
        assertEq(resolver.texts(ALICE, "guild.status"), "active");
    }

    function test_dnsName() public view {
        assertEq(reg.dnsName("alice"), ALICE);
    }

    function test_takenLabelReverts() public {
        vm.prank(alice);
        reg.register("alice", "security");
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(CertRegistrar.LabelTaken.selector, "alice"));
        reg.register("alice", "gas");
        assertEq(resolver.texts(ALICE, "guild.skills"), "security", "records of a taken name are untouched");
        assertEq(resolver.addrs(ALICE, 60), abi.encodePacked(alice));
    }

    function test_invalidLabelsRevert() public {
        // "ab--c": ENSIP-15 rejects "--" at positions 3-4, so such a name could never be read back.
        string[8] memory bad = ["al", "Alice", "a.b.c", "al ice", "alice_", "", "abcdefghijklmnopqrstuvwxyz0123456", "ab--c"];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(CertRegistrar.InvalidLabel.selector, bad[i]));
            vm.prank(alice);
            reg.register(bad[i], "security");
        }
    }

    function test_validLabelEdges() public {
        vm.startPrank(alice);
        reg.register("a-1", "gas");
        reg.register("abcdefghijklmnopqrstuvwxyz012345", "gas"); // 32 chars
        reg.register("a--bc", "gas"); // "--" elsewhere is fine
        reg.register("abc--d", "gas");
        vm.stopPrank();
        assertEq(registry.owners("a-1"), alice);
    }
}
