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
