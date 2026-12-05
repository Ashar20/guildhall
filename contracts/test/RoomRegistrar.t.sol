// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {RoomRegistrar} from "../src/RoomRegistrar.sol";
import {MockRegistry, MockResolver} from "./mocks/ENSv2Mocks.sol";

contract RoomRegistrarTest is Test {
    // DNS wire format of "rooms.guildhall.eth"
    bytes constant PARENT = hex"05726f6f6d73096775696c6468616c6c0365746800";
    // "vault-k3f9.rooms.guildhall.eth"
    bytes constant ROOM = hex"0a7661756c742d6b33663905726f6f6d73096775696c6468616c6c0365746800";

    MockRegistry registry;
    MockResolver resolver;
    RoomRegistrar reg;
    address client = makeAddr("client");
    address rando = makeAddr("rando");
    address members; // stands in for the client's member UserRegistry (needs code)

    event Opened(string slug, address indexed client, address memberRegistry);

    function setUp() public {
        registry = new MockRegistry();
        resolver = new MockResolver();
        reg = new RoomRegistrar(registry, resolver, PARENT);
        registry.setRegistrar(address(reg));
        resolver.setWriter(address(reg));
        members = address(new MockRegistry());
    }

    function _records() internal pure returns (string[] memory keys, string[] memory values) {
        keys = new string[](3);
        values = new string[](3);
        (keys[0], values[0]) = ("guild.view", "public");
        (keys[1], values[1]) = ("guild.steer", "certified:security");
        (keys[2], values[2]) = ("guild.target", "src/demo/VulnerableVault.sol");
    }

    function test_openMintsToCallerWithMemberRegistryAndWritesRecords() public {
        (string[] memory keys, string[] memory values) = _records();
        vm.expectEmit(true, true, true, true);
        emit Opened("vault-k3f9", client, members);
        vm.prank(client);
        reg.open("vault-k3f9", members, keys, values);

        assertEq(registry.owners("vault-k3f9"), client);
        assertEq(registry.lastSubregistry(), members, "room's subnames live in the client's member registry");
        assertEq(registry.lastResolver(), address(resolver));
        assertEq(registry.lastRoles(), 0, "holder gets no roles: the rules are fixed at open");
        assertEq(registry.lastExpiry(), type(uint64).max);
        assertEq(resolver.texts(ROOM, "guild.view"), "public");
        assertEq(resolver.texts(ROOM, "guild.steer"), "certified:security");
        assertEq(resolver.texts(ROOM, "guild.target"), "src/demo/VulnerableVault.sol");
        assertEq(resolver.writes(), 3);
    }

    function test_dnsName() public view {
        assertEq(reg.dnsName("vault-k3f9"), ROOM);
    }

    function test_takenSlugRevertsAndLeavesRecords() public {
        (string[] memory keys, string[] memory values) = _records();
        vm.prank(client);
        reg.open("vault-k3f9", members, keys, values);
        values[2] = "src/demo/SafeVault.sol";
        vm.prank(rando);
        vm.expectRevert(abi.encodeWithSelector(RoomRegistrar.LabelTaken.selector, "vault-k3f9"));
        reg.open("vault-k3f9", members, keys, values);
        assertEq(resolver.texts(ROOM, "guild.target"), "src/demo/VulnerableVault.sol");
    }

    function test_onlyGuildKeys() public {
        string[] memory keys = new string[](2);
        string[] memory values = new string[](2);
        (keys[0], values[0]) = ("guild.view", "public");
        string[4] memory bad = ["addr", "guild", "guildx.score", "avatar"];
        for (uint256 i; i < bad.length; i++) {
            (keys[1], values[1]) = (bad[i], "x");
            vm.expectRevert(abi.encodeWithSelector(RoomRegistrar.BadKey.selector, bad[i]));
            vm.prank(client);
            reg.open("vault-k3f9", members, keys, values);
        }
        assertEq(registry.owners("vault-k3f9"), address(0), "nothing minted");
        assertEq(resolver.writes(), 0);
    }

    function test_lengthMismatchReverts() public {
        string[] memory keys = new string[](1);
        string[] memory values = new string[](0);
        keys[0] = "guild.view";
        vm.expectRevert(RoomRegistrar.LengthMismatch.selector);
        vm.prank(client);
        reg.open("vault-k3f9", members, keys, values);
    }

    function test_memberRegistryMustBeAContract() public {
        (string[] memory keys, string[] memory values) = _records();
        vm.expectRevert(RoomRegistrar.NoMemberRegistry.selector);
        vm.prank(client);
        reg.open("vault-k3f9", rando, keys, values);
    }

    function test_invalidSlugsRevert() public {
        (string[] memory keys, string[] memory values) = _records();
        // a dot would write records on a deeper (someone else's) name; "--" at 3-4 fails ENSIP-15
        string[6] memory bad = ["ab", "Vault", "a.vault", "vault_1", "abcdefghijklmnopqrstuvwxyz0123456", "va--ult"];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(abi.encodeWithSelector(RoomRegistrar.InvalidLabel.selector, bad[i]));
            vm.prank(client);
            reg.open(bad[i], members, keys, values);
        }
    }
}
