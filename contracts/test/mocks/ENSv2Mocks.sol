// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IUserRegistry, IPermissionedResolver, IPermissionedRegistry, RootGrant, ITextResolver, DnsNames} from "../../src/ENSv2.sol";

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

    /// Test helper: set a text record directly (as the platform / scorer would).
    function putText(bytes calldata name, string calldata key, string calldata value) external {
        texts[name][key] = value;
    }

    /// ENSIP-10 read: only `text(node, key)`, and the node must be the name's namehash.
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        if (bytes4(data[:4]) != ITextResolver.text.selector) revert UnsupportedRead();
        (bytes32 node, string memory key) = abi.decode(data[4:], (bytes32, string));
        if (node != DnsNames.namehash(name)) revert NodeMismatch();
        return abi.encode(texts[name][key]);
    }

    error UnsupportedRead();
    error NodeMismatch();
}

interface IERC1155ReceiverMin {
    function onERC1155Received(address operator, address from, uint256 id, uint256 value, bytes calldata data)
        external
        returns (bytes4);
}

/// Stands in for an ENSv2 PermissionedRegistry / UserRegistry with root roles only (no per-token roles):
/// register needs ROLE_REGISTRAR, unregister ROLE_UNREGISTER, setSubregistry ROLE_SET_SUBREGISTRY. Token
/// ids carry a version in their low 32 bits that unregister bumps, as in the real registry.
contract MockPermissionedRegistry is IPermissionedRegistry {
    uint256 constant ROLE_REGISTRAR = 1 << 0;
    uint256 constant ROLE_UNREGISTER = 1 << 12;
    uint256 constant ROLE_SET_SUBREGISTRY = 1 << 20;

    struct Entry {
        address owner;
        address subregistry;
        address resolver;
        uint32 version;
    }

    mapping(uint256 => Entry) internal entries;
    mapping(address => uint256) public rootRoles;
    bool public initialized;

    error Unauthorized(uint256 roleBitmap, address account);
    error LabelAlreadyRegistered(string label);
    error NotRegistered(uint256 anyId);
    error AlreadyInitialized();

    function initialize(RootGrant[] calldata grants) external {
        if (initialized) revert AlreadyInitialized();
        initialized = true;
        for (uint256 i; i < grants.length; i++) {
            rootRoles[grants[i].account] |= grants[i].roleBitmap;
        }
    }

    /// Test helper: set an account's root roles directly.
    function setRootRoles(address account, uint256 roleBitmap) external { rootRoles[account] = roleBitmap; }

    function grantRootRoles(uint256 roleBitmap, address account) external returns (bool) {
        _check(roleBitmap << 128);
        rootRoles[account] |= roleBitmap;
        return true;
    }

    function hasRootRoles(uint256 roleBitmap, address account) external view returns (bool) {
        return rootRoles[account] & roleBitmap == roleBitmap;
    }

    function register(string calldata label, address owner, address registry, address resolver, uint256, uint64)
        external
        returns (uint256)
    {
        _check(ROLE_REGISTRAR);
        Entry storage e = entries[_id(label)];
        if (e.owner != address(0)) revert LabelAlreadyRegistered(label);
        (e.owner, e.subregistry, e.resolver) = (owner, registry, resolver);
        uint256 tokenId = _withVersion(_id(label), e.version);
        // The real registry mints an ERC1155, which calls a contract owner's onERC1155Received.
        if (owner.code.length > 0) {
            bytes4 r = IERC1155ReceiverMin(owner).onERC1155Received(msg.sender, address(0), tokenId, 1, "");
            if (r != IERC1155ReceiverMin.onERC1155Received.selector) revert Unauthorized(0, owner);
        }
        return tokenId;
    }

    function unregister(uint256 anyId) external {
        _check(ROLE_UNREGISTER);
        Entry storage e = _entry(anyId);
        delete e.owner;
        delete e.subregistry;
        delete e.resolver;
        e.version++;
    }

    function setSubregistry(uint256 anyId, address registry) external {
        _check(ROLE_SET_SUBREGISTRY);
        _entry(anyId).subregistry = registry;
    }

    function findOwner(string calldata label) external view returns (address) { return entries[_id(label)].owner; }
    function getSubregistry(string calldata label) external view returns (address) { return entries[_id(label)].subregistry; }
    function getResolver(string calldata label) external view returns (address) { return entries[_id(label)].resolver; }

    function findTokenId(string calldata label) external view returns (uint256) {
        return _withVersion(_id(label), entries[_id(label)].version);
    }

    function _entry(uint256 anyId) internal view returns (Entry storage e) {
        e = entries[_withVersion(anyId, 0)];
        if (e.owner == address(0)) revert NotRegistered(anyId);
    }

    function _check(uint256 roleBitmap) internal view {
        if (rootRoles[msg.sender] & roleBitmap != roleBitmap) revert Unauthorized(roleBitmap, msg.sender);
    }

    /// Storage key of a label: its labelhash with the version bits zeroed.
    function _id(string calldata label) internal pure returns (uint256) {
        return _withVersion(uint256(keccak256(bytes(label))), 0);
    }

    function _withVersion(uint256 anyId, uint32 version) internal pure returns (uint256) {
        // LibLabel.withVersion: replace the low 32 bits (the truncation is the point).
        // forge-lint: disable-next-line(unsafe-typecast)
        return anyId ^ uint32(anyId) ^ version;
    }
}

/// Stands in for a PermissionedResolver proxy: root roles from initialize, text and data records keyed
/// by the DNS-encoded name.
contract MockDataResolver {
    uint256 constant ROLE_SET_TEXT = 1 << 4;
    uint256 constant ROLE_SET_DATA = 1 << 24;

    mapping(address => uint256) public rootRoles;
    mapping(bytes => mapping(string => string)) public texts;
    mapping(bytes => mapping(string => bytes)) public datas;
    bool public initialized;
    uint256 public initCalls;

    error Unauthorized(uint256 roleBitmap, address account);
    error AlreadyInitialized();

    function initialize(RootGrant[] calldata grants, bytes[] calldata calls) external {
        if (initialized) revert AlreadyInitialized();
        initialized = true;
        for (uint256 i; i < grants.length; i++) {
            rootRoles[grants[i].account] |= grants[i].roleBitmap;
        }
        initCalls = calls.length;
    }

    function setText(bytes calldata name, string calldata key, string calldata value) external {
        _check(ROLE_SET_TEXT);
        texts[name][key] = value;
    }

    function setData(bytes calldata name, string calldata key, bytes calldata value) external {
        _check(ROLE_SET_DATA);
        datas[name][key] = value;
    }

    function _check(uint256 roleBitmap) internal view {
        if (rootRoles[msg.sender] & roleBitmap != roleBitmap) revert Unauthorized(roleBitmap, msg.sender);
    }
}

/// Stands in for the VerifiableFactory: CREATE2 at keccak256(abi.encode(msg.sender, salt)) (a second
/// deploy with the same sender and salt reverts), then calls the init data on the new proxy. The
/// "implementation" picks which mock to deploy.
contract MockFactory {
    address public immutable registryImpl = address(0x1111);
    address public immutable resolverImpl = address(0x2222);

    address public lastProxy;
    address public lastImpl;
    uint256 public lastSalt;
    bytes public lastInit;
    uint256 public deploys;

    error UnknownImplementation(address implementation);
    error InitFailed(bytes reason);

    function deployProxy(address implementation, uint256 salt, bytes calldata data) external returns (address proxy) {
        bytes32 outer = keccak256(abi.encode(msg.sender, salt));
        if (implementation == registryImpl) proxy = address(new MockPermissionedRegistry{salt: outer}());
        else if (implementation == resolverImpl) proxy = address(new MockDataResolver{salt: outer}());
        else revert UnknownImplementation(implementation);
        (bool ok, bytes memory reason) = proxy.call(data);
        if (!ok) revert InitFailed(reason);
        (lastProxy, lastImpl, lastSalt, lastInit) = (proxy, implementation, salt, data);
        deploys++;
    }
}
