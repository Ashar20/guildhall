// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IUserRegistry, IPermissionedResolver, SubnameLabels} from "./ENSv2.sol";

/// @notice Room creation: a client opens `<slug>.rooms.guildhall.eth` for themselves. The client's wallet
/// first deploys the room's member UserRegistry (client = admin + registrar, so the client can mint
/// member names and hand the registrar role to a lead); `open` then mints the slug to the caller with
/// that registry as its subregistry and writes the room's guild.* rules.
///
/// The platform grants this contract ROLE_REGISTRAR on rooms.guildhall.eth's registry and ROLE_SET_TEXT
/// on the platform resolver. That resolver role is resolver-wide (it also covers certification names and
/// their guild.score), so the contract only ever writes text records of the name it mints in the same
/// call (a taken slug reverts before any write), only under `guild.` keys, and the slug must be a
/// single valid label. The holder gets no roles, so the rules are fixed once the room is open.
contract RoomRegistrar {
    IUserRegistry public immutable registry;
    IPermissionedResolver public immutable resolver;
    /// DNS wire format of the parent, e.g. "\x05rooms\x09guildhall\x03eth\x00".
    bytes public parentDns;

    event Opened(string slug, address indexed client, address memberRegistry);

    error InvalidLabel(string label);
    error LabelTaken(string label);
    error BadKey(string key);
    error LengthMismatch();
    error NoMemberRegistry();

    constructor(IUserRegistry registry_, IPermissionedResolver resolver_, bytes memory parentDns_) {
        registry = registry_;
        resolver = resolver_;
        parentDns = parentDns_;
    }

    function open(string calldata slug, address memberRegistry, string[] calldata keys, string[] calldata values) external {
        if (!SubnameLabels.valid(slug)) revert InvalidLabel(slug);
        if (keys.length != values.length) revert LengthMismatch();
        for (uint256 i; i < keys.length; i++) {
            if (!isGuildKey(keys[i])) revert BadKey(keys[i]);
        }
        if (memberRegistry.code.length == 0) revert NoMemberRegistry();
        if (registry.findOwner(slug) != address(0)) revert LabelTaken(slug);
        registry.register(slug, msg.sender, memberRegistry, address(resolver), 0, type(uint64).max);

        bytes memory name = SubnameLabels.dnsName(slug, parentDns);
        for (uint256 i; i < keys.length; i++) {
            resolver.setText(name, keys[i], values[i]);
        }
        emit Opened(slug, msg.sender, memberRegistry);
    }

    function dnsName(string calldata slug) public view returns (bytes memory) {
        return SubnameLabels.dnsName(slug, parentDns);
    }

    /// "guild." followed by at least one character.
    function isGuildKey(string calldata key) public pure returns (bool) {
        bytes calldata k = bytes(key);
        return k.length > 6 && bytes6(k[:6]) == bytes6("guild.");
    }
}
