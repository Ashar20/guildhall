// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IUserRegistry, IPermissionedResolver, SubnameLabels} from "./ENSv2.sol";

/// @notice Steerer self-registration: anyone mints `<label>.certified.guildhall.eth` to themselves, with
/// addr = caller, their skills, score 0 and status active. The platform grants this contract
/// ROLE_REGISTRAR on the registry and ROLE_SET_TEXT | ROLE_SET_ADDRESS on the resolver; it only ever
/// writes records of the name it has just minted, so it cannot touch an existing name (including its
/// score). The holder gets no roles, so they cannot repoint the resolver and forge a score.
///
/// One cert name per wallet: `certOf[wallet]` is set on register (or by the deployer's one-time `preload`
/// of certs minted by the previous registrar). A wallet that has one, including one whose cert the platform
/// has revoked (guild.status != active), cannot register another, so revocation cannot be sidestepped by
/// minting a fresh label at score 0.
contract CertRegistrar {
    IUserRegistry public immutable registry;
    IPermissionedResolver public immutable resolver;
    /// DNS wire format of the parent, e.g. "\x09certified\x09guildhall\x03eth\x00".
    bytes public parentDns;
    /// Who may `preload` (until `isSealed`).
    address public immutable deployer;
    /// The cert label each wallet holds ("" = none).
    mapping(address => string) public certOf;
    /// Set by `seal()` or by the first `register`; `preload` is closed after that.
    bool public isSealed;

    event Registered(string label, address indexed owner, string skills);

    error InvalidLabel(string label);
    error LabelTaken(string label);
    error WalletHasCert(address owner);
    error NotDeployer();
    error AlreadySealed();
    error LengthMismatch();

    constructor(IUserRegistry registry_, IPermissionedResolver resolver_, bytes memory parentDns_) {
        registry = registry_;
        resolver = resolver_;
        parentDns = parentDns_;
        deployer = msg.sender;
    }

    /// One-time import of certs minted by the previous registrar, so their holders count as having one.
    /// Deployer only, before `seal()` and before the first `register`. Reverts if a wallet already has one.
    function preload(address[] calldata owners, string[] calldata labels) external {
        if (msg.sender != deployer) revert NotDeployer();
        if (isSealed) revert AlreadySealed();
        if (owners.length != labels.length) revert LengthMismatch();
        for (uint256 i; i < owners.length; i++) {
            if (bytes(certOf[owners[i]]).length != 0) revert WalletHasCert(owners[i]);
            if (bytes(labels[i]).length == 0) revert InvalidLabel(labels[i]);
            certOf[owners[i]] = labels[i];
        }
    }

    function seal() external {
        if (msg.sender != deployer) revert NotDeployer();
        isSealed = true;
    }

    function register(string calldata label, string calldata skills) external {
        if (bytes(certOf[msg.sender]).length != 0) revert WalletHasCert(msg.sender);
        if (!validLabel(label)) revert InvalidLabel(label);
        if (registry.findOwner(label) != address(0)) revert LabelTaken(label);
        isSealed = true;
        certOf[msg.sender] = label;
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
