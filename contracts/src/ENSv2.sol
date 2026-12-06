// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// ENSv2 UserRegistry (holds a parent's subnames, e.g. certified.guildhall.eth's or rooms.guildhall.eth's).
interface IUserRegistry {
    function register(string calldata label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry)
        external
        returns (uint256);
    function findOwner(string calldata label) external view returns (address);
}

/// ENSv2 PermissionedResolver: setters take the DNS-encoded name.
interface IPermissionedResolver {
    function setText(bytes calldata name, string calldata key, string calldata value) external;
    function setAddress(bytes calldata name, uint256 coinType, bytes calldata addressBytes) external;
}

/// ENSIP-10 read path of the PermissionedResolver: `resolve(dnsName, abi.encodeCall(text, (node, key)))`
/// returns the ABI-encoded result of the inner call (the resolver reverts on a bare `text(node, key)`; see
/// readTextFrom in packages/ens/src/v2.ts).
interface IExtendedResolver {
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory);
}

/// The inner call passed to IExtendedResolver.resolve for a text record.
interface ITextResolver {
    function text(bytes32 node, string calldata key) external view returns (string memory);
}

/// The ENSv2 PermissionedRegistry surface beyond IUserRegistry (UserRegistry implements both). Every
/// `anyId` accepts a labelhash, token id or resource; `findTokenId` is the registry's own label -> token id.
interface IPermissionedRegistry is IUserRegistry {
    function setSubregistry(uint256 anyId, address registry) external;
    function unregister(uint256 anyId) external;
    function getSubregistry(string calldata label) external view returns (address);
    function getResolver(string calldata label) external view returns (address);
    function findTokenId(string calldata label) external view returns (uint256);
    function grantRootRoles(uint256 roleBitmap, address account) external returns (bool);
    function hasRootRoles(uint256 roleBitmap, address account) external view returns (bool);
}

/// Grant tuple of the ENSv2 initializers (IEACGrantInitializable): roles on the root resource.
struct RootGrant {
    address account;
    uint256 roleBitmap;
}

/// UserRegistry's initializer (proxy init data for VerifiableFactory.deployProxy).
interface IUserRegistryInit {
    function initialize(RootGrant[] calldata grants) external;
}

/// PermissionedResolver's initializer: root grants, then a multicall run without role checks.
interface IPermissionedResolverInit {
    function initialize(RootGrant[] calldata grants, bytes[] calldata calls) external;
}

/// PermissionedResolver's ENSIP-24 data setter (role ROLE_SET_DATA).
interface IDataSetter {
    function setData(bytes calldata name, string calldata key, bytes calldata value) external;
}

/// ENS VerifiableFactory: CREATE2 proxy at keccak256(abi.encode(msg.sender, salt)), then initialize(impl, data).
interface IVerifiableFactory {
    function deployProxy(address implementation, uint256 salt, bytes calldata data) external returns (address);
    function predictProxyAddress(address deployer, uint256 salt) external view returns (address);
}

/// Label rule shared by the platform's registrars (and the web's labelError).
library SubnameLabels {
    /// a-z, 0-9 and '-', 3 to 32 characters, and not "--" at positions 3-4 (ENSIP-15 rejects those, so
    /// such a name could be minted but never normalized or read back). No dots: one label, one level.
    function valid(string calldata label) internal pure returns (bool) {
        bytes calldata b = bytes(label);
        if (b.length < 3 || b.length > 32) return false;
        if (b.length >= 4 && b[2] == "-" && b[3] == "-") return false;
        for (uint256 i; i < b.length; i++) {
            bytes1 c = b[i];
            if (!((c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c == "-")) return false;
        }
        return true;
    }

    /// `label` + parent in DNS wire format (one length byte; valid labels are at most 32 bytes).
    function dnsName(string calldata label, bytes memory parentDns) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(bytes(label).length), label, parentDns);
    }
}

/// ENS namehash of a DNS wire-format name ("\x05alice\x09certified..\x00"). Reverts on malformed input.
library DnsNames {
    error MalformedName();

    function namehash(bytes memory dns) internal pure returns (bytes32 node) {
        return _namehash(dns, 0);
    }

    function _namehash(bytes memory dns, uint256 offset) private pure returns (bytes32) {
        if (offset >= dns.length) revert MalformedName();
        uint256 len = uint8(dns[offset]);
        if (len == 0) {
            if (offset + 1 != dns.length) revert MalformedName();
            return bytes32(0);
        }
        if (offset + 1 + len >= dns.length) revert MalformedName();
        bytes32 labelHash;
        assembly {
            labelHash := keccak256(add(add(dns, 0x21), offset), len)
        }
        return keccak256(abi.encodePacked(_namehash(dns, offset + 1 + len), labelHash));
    }
}
