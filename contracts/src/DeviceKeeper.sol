// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {
    IUserRegistry,
    IPermissionedRegistry,
    IPermissionedResolver,
    IDataSetter,
    IUserRegistryInit,
    IPermissionedResolverInit,
    IVerifiableFactory,
    RootGrant,
    SubnameLabels
} from "./ENSv2.sol";

/// @notice Steer devices as ENS names: `<device>.<cert>.certified.guildhall.eth`, minted and deleted by
/// the cert name's current owner. On an owner's first device the cert name gets its own UserRegistry
/// (a VerifiableFactory proxy, salt = cert namehash + owner, so a re-issued cert name never inherits
/// devices), attached with `setSubregistry` on the certified registry. Device names point at this
/// contract's own PermissionedResolver, which holds each device's records:
///   data `guild.device.pubkey` = 65-byte uncompressed P-256 key (0x04 || x || y),
///   text `guild.device.rpid`, text `guild.device.synced` = "1" | "0".
///
/// Powers: the platform grants ROLE_SET_SUBREGISTRY at the certified registry's root (not per name: a
/// per-name grant regenerates the cert's token id). In each device registry this contract holds only
/// ROLE_REGISTRAR | ROLE_UNREGISTER (no upgrade, no admin roles), and it holds no role on the platform
/// resolver, so it can't touch a cert name's own records (guild.score, address, skills).
contract DeviceKeeper {
    uint256 public constant MAX_DEVICES = 8;

    // ENSv2 role bits (RegistryRolesLib)
    uint256 internal constant ROLE_REGISTRAR = 1 << 0;
    uint256 internal constant ROLE_UNREGISTER = 1 << 12;
    /// Every role and every admin role (as deployResolverCalldata grants a resolver's owner).
    uint256 internal constant ALL_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111;

    string internal constant KEY_PUBKEY = "guild.device.pubkey";
    string internal constant KEY_RPID = "guild.device.rpid";
    string internal constant KEY_SYNCED = "guild.device.synced";
    uint256 internal constant NOT_FOUND = type(uint256).max;

    IPermissionedRegistry public immutable certRegistry;
    IVerifiableFactory public immutable factory;
    address public immutable userRegistryImpl;
    /// This contract's own PermissionedResolver (it is the resolver's admin).
    address public immutable deviceResolver;
    /// Namehash of the cert parent (e.g. certified.guildhall.eth).
    bytes32 public immutable certParentNode;
    /// DNS wire format of the cert parent, e.g. "\x09certified\x09guildhall\x03eth\x00".
    bytes public certParentDns;

    /// keccak256(abi.encode(certLabel, owner)) => device labels in add order / device registry.
    mapping(bytes32 => string[]) internal _devices;
    mapping(bytes32 => address) internal _registries;

    event DeviceAdded(string certLabel, string deviceLabel, address indexed owner);
    event DeviceRemoved(string certLabel, string deviceLabel, address indexed owner);

    error NotCertOwner();
    error InvalidLabel(string label);
    error DeviceExists(string deviceLabel);
    error NoSuchDevice(string deviceLabel);
    error TooManyDevices();
    error BadPubkey();

    constructor(
        IUserRegistry certRegistry_,
        address factory_,
        address userRegistryImpl_,
        address resolverImpl,
        bytes memory certParentDns_
    ) {
        certRegistry = IPermissionedRegistry(address(certRegistry_));
        factory = IVerifiableFactory(factory_);
        userRegistryImpl = userRegistryImpl_;
        certParentDns = certParentDns_;
        certParentNode = _namehash(certParentDns_);

        // Same init encoding and salt as deployResolverCalldata(this) in packages/ens/src/v2.ts.
        RootGrant[] memory grants = new RootGrant[](1);
        grants[0] = RootGrant(address(this), ALL_ROLES);
        deviceResolver = IVerifiableFactory(factory_).deployProxy(
            resolverImpl,
            uint256(keccak256(abi.encode(keccak256("OwnedResolver"), address(this), uint256(0)))),
            abi.encodeCall(IPermissionedResolverInit.initialize, (grants, new bytes[](0)))
        );
    }

    /// Mint `deviceLabel.certLabel.<parent>` to the caller (the cert name's current owner) and write the
    /// device's key, rpId and synced flag. The first device deploys and attaches the device registry.
    function addDevice(string calldata certLabel, string calldata deviceLabel, bytes calldata pubkey, string calldata rpId, bool synced)
        external
    {
        _checkCertOwner(certLabel);
        if (!SubnameLabels.valid(deviceLabel)) revert InvalidLabel(deviceLabel);
        if (pubkey.length != 65 || pubkey[0] != 0x04) revert BadPubkey();

        bytes32 k = _key(certLabel, msg.sender);
        string[] storage list = _devices[k];
        if (_indexOf(list, deviceLabel) != NOT_FOUND) revert DeviceExists(deviceLabel);
        if (list.length >= MAX_DEVICES) revert TooManyDevices();

        // Effects before interactions: register mints an ERC1155, whose receive hook on a contract owner
        // could re-enter addDevice; with the label already listed, the cap and duplicate checks hold.
        list.push(deviceLabel);
        address reg = _attachedRegistry(certLabel, k);
        IPermissionedRegistry(reg).register(deviceLabel, msg.sender, address(0), deviceResolver, 0, type(uint64).max);
        _writeRecords(deviceName(certLabel, deviceLabel), pubkey, rpId, synced ? "1" : "0");
        emit DeviceAdded(certLabel, deviceLabel, msg.sender);
    }

    /// Delete the device name (unregister) and clear its three records.
    function removeDevice(string calldata certLabel, string calldata deviceLabel) external {
        _checkCertOwner(certLabel);
        bytes32 k = _key(certLabel, msg.sender);
        string[] storage list = _devices[k];
        uint256 i = _indexOf(list, deviceLabel);
        if (i == NOT_FOUND) revert NoSuchDevice(deviceLabel);

        IPermissionedRegistry reg = IPermissionedRegistry(_registries[k]);
        reg.unregister(reg.findTokenId(deviceLabel));
        for (; i + 1 < list.length; i++) {
            list[i] = list[i + 1]; // keep add order
        }
        list.pop();

        _writeRecords(deviceName(certLabel, deviceLabel), "", "", "");
        emit DeviceRemoved(certLabel, deviceLabel, msg.sender);
    }

    /// The cert name's current owner's device labels, in add order (empty if it has no owner).
    function devicesOf(string calldata certLabel) external view returns (string[] memory) {
        address owner = certRegistry.findOwner(certLabel);
        if (owner == address(0)) return new string[](0);
        return _devices[_key(certLabel, owner)];
    }

    /// The cert name's current owner's device registry, or 0 if the name has no owner or they have none.
    function registryOf(string calldata certLabel) external view returns (address) {
        address owner = certRegistry.findOwner(certLabel);
        if (owner == address(0)) return address(0);
        return _registries[_key(certLabel, owner)];
    }

    /// VerifiableFactory salt of the device registry of `certLabel` while held by `owner`.
    function registrySalt(string calldata certLabel, address owner) public view returns (uint256) {
        bytes32 certNode = keccak256(abi.encodePacked(certParentNode, keccak256(bytes(certLabel))));
        return uint256(keccak256(abi.encode(keccak256("DeviceRegistry"), certNode, owner)));
    }

    /// DNS wire format of `deviceLabel.certLabel.<parent>`, as the resolver's setters take it.
    function deviceName(string calldata certLabel, string calldata deviceLabel) public view returns (bytes memory) {
        return abi.encodePacked(uint8(bytes(deviceLabel).length), deviceLabel, SubnameLabels.dnsName(certLabel, certParentDns));
    }

    /// The caller's device registry for `certLabel` (deployed on first use), attached to the cert name:
    /// on the first device, and again if the cert was re-issued to the same owner (unregister clears a
    /// name's subregistry).
    /// Attaching replaces whatever subregistry the cert name had. Cert names have none today (the
    /// spec: they are registered with no subregistry), so nothing is lost.
    function _attachedRegistry(string calldata certLabel, bytes32 k) internal returns (address reg) {
        reg = _registries[k];
        if (reg == address(0)) {
            RootGrant[] memory grants = new RootGrant[](1);
            grants[0] = RootGrant(address(this), ROLE_REGISTRAR | ROLE_UNREGISTER);
            reg = factory.deployProxy(
                userRegistryImpl, registrySalt(certLabel, msg.sender), abi.encodeCall(IUserRegistryInit.initialize, (grants))
            );
            _registries[k] = reg;
        }
        if (certRegistry.getSubregistry(certLabel) != reg) {
            certRegistry.setSubregistry(certRegistry.findTokenId(certLabel), reg);
        }
    }

    /// Write (or, with empty values, clear) a device's three records.
    function _writeRecords(bytes memory name, bytes memory pubkey, string memory rpId, string memory synced) internal {
        IDataSetter(deviceResolver).setData(name, KEY_PUBKEY, pubkey);
        IPermissionedResolver(deviceResolver).setText(name, KEY_RPID, rpId);
        IPermissionedResolver(deviceResolver).setText(name, KEY_SYNCED, synced);
    }

    function _checkCertOwner(string calldata certLabel) internal view {
        // The length cap keeps the DNS length byte honest (a held cert name always fits).
        uint256 len = bytes(certLabel).length;
        if (len == 0 || len > 255) revert InvalidLabel(certLabel);
        if (certRegistry.findOwner(certLabel) != msg.sender) revert NotCertOwner();
    }

    function _key(string calldata certLabel, address owner) internal pure returns (bytes32) {
        return keccak256(abi.encode(certLabel, owner));
    }

    function _indexOf(string[] storage list, string calldata label) internal view returns (uint256) {
        bytes32 h = keccak256(bytes(label));
        for (uint256 i; i < list.length; i++) {
            if (keccak256(bytes(list[i])) == h) return i;
        }
        return NOT_FOUND;
    }

    /// ENS namehash of a DNS wire-format name.
    function _namehash(bytes memory dns) internal pure returns (bytes32 node) {
        uint256[] memory starts = new uint256[](dns.length);
        uint256 n;
        uint256 i;
        while (i < dns.length && dns[i] != 0) {
            starts[n++] = i;
            i += uint8(dns[i]) + 1;
        }
        while (n > 0) {
            uint256 s = starts[--n];
            uint256 len = uint8(dns[s]);
            bytes memory label = new bytes(len);
            for (uint256 j; j < len; j++) {
                label[j] = dns[s + 1 + j];
            }
            node = keccak256(abi.encodePacked(node, keccak256(label)));
        }
    }
}
