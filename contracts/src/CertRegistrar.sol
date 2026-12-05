// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IUserRegistry, IPermissionedResolver, SubnameLabels} from "./ENSv2.sol";

/// @notice Steerer self-registration: anyone mints `<label>.certified.guildhall.eth` to themselves, with
/// addr = caller, their skills, score 0 and status active. The platform grants this contract
/// ROLE_REGISTRAR on the registry and ROLE_SET_TEXT | ROLE_SET_ADDRESS on the resolver; it only ever
/// writes records of the name it has just minted, so it cannot touch an existing name (including its
/// score). The holder gets no roles, so they cannot repoint the resolver and forge a score.
contract CertRegistrar {
    IUserRegistry public immutable registry;
    IPermissionedResolver public immutable resolver;
    /// DNS wire format of the parent, e.g. "\x09certified\x09guildhall\x03eth\x00".
    bytes public parentDns;

    event Registered(string label, address indexed owner, string skills);

    error InvalidLabel(string label);
    error LabelTaken(string label);

    constructor(IUserRegistry registry_, IPermissionedResolver resolver_, bytes memory parentDns_) {
        registry = registry_;
        resolver = resolver_;
        parentDns = parentDns_;
    }

    function register(string calldata label, string calldata skills) external {
        if (!validLabel(label)) revert InvalidLabel(label);
        if (registry.findOwner(label) != address(0)) revert LabelTaken(label);
        registry.register(label, msg.sender, address(0), address(resolver), 0, type(uint64).max);

        bytes memory name = dnsName(label);
        resolver.setAddress(name, 60, abi.encodePacked(msg.sender));
        resolver.setText(name, "guild.skills", skills);
        resolver.setText(name, "guild.score", "0");
        resolver.setText(name, "guild.status", "active");
        emit Registered(label, msg.sender, skills);
    }

    function dnsName(string calldata label) public view returns (bytes memory) {
        return SubnameLabels.dnsName(label, parentDns);
    }

    /// Same rule as the web's labelError (SubnameLabels.valid). The live deployment predates the "--" rule.
    function validLabel(string calldata label) public pure returns (bool) {
        return SubnameLabels.valid(label);
    }
}
