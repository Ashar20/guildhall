// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IUserRegistry, IPermissionedResolver} from "../../src/ENSv2.sol";

/// Stands in for the ENSv2 UserRegistry: only `registrar` may mint, a taken label reverts.
contract MockRegistry is IUserRegistry {
    address public registrar;
    mapping(string => address) public owners;
    string public lastLabel;
    address public lastSubregistry;
    address public lastResolver;
    uint256 public lastRoles;
    uint64 public lastExpiry;

    error LabelAlreadyRegistered(string label);
    error Unauthorized();

    function setRegistrar(address r) external { registrar = r; }

    function register(string calldata label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry)
        external
        returns (uint256)
    {
        if (msg.sender != registrar) revert Unauthorized();
        if (owners[label] != address(0)) revert LabelAlreadyRegistered(label);
        owners[label] = owner;
        (lastLabel, lastSubregistry, lastResolver, lastRoles, lastExpiry) = (label, registry, resolver, roleBitmap, expiry);
        return uint256(keccak256(bytes(label)));
    }

    function findOwner(string calldata label) external view returns (address) { return owners[label]; }
}

/// Stands in for the PermissionedResolver: records are keyed by the DNS-encoded name.
contract MockResolver is IPermissionedResolver {
    address public writer;
    mapping(bytes => mapping(string => string)) public texts;
    mapping(bytes => mapping(uint256 => bytes)) public addrs;
    uint256 public writes;

    error Unauthorized();

    function setWriter(address w) external { writer = w; }

    function setText(bytes calldata name, string calldata key, string calldata value) external {
        if (msg.sender != writer) revert Unauthorized();
        texts[name][key] = value;
        writes++;
    }

    function setAddress(bytes calldata name, uint256 coinType, bytes calldata addressBytes) external {
        if (msg.sender != writer) revert Unauthorized();
        addrs[name][coinType] = addressBytes;
        writes++;
    }
}
