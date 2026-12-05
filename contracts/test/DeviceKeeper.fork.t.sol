// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {DeviceKeeper} from "../src/DeviceKeeper.sol";
import {IUserRegistry, IPermissionedRegistry} from "../src/ENSv2.sol";

interface IUniversalHelper {
    function findParentRegistry(bytes calldata name) external view returns (address);
}

interface IExtendedResolver {
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory);
}

interface IRecordReads {
    function text(bytes32 node, string calldata key) external view returns (string memory);
    function data(bytes32 node, string calldata key) external view returns (bytes memory);
}

/// DeviceKeeper against the deployed ENSv2 contracts on a Sepolia fork. Sends nothing.
///
///   forge test --mc DeviceKeeperFork --fork-url $SEPOLIA_RPC_URL
///
/// Skips unless forked onto Sepolia (--fork-url) or SEPOLIA_RPC_URL is set. ENSv2 addresses are read
/// from ENS_V2 in packages/ens/src/v2.ts (their only home). Optional env:
///   CERT_PARENT      cert parent name (default certified.guildhall.eth)
///   FORK_CERT_LABEL  an existing cert label (default alice)
///   DEPLOYER_ADDRESS the certified registry's root admin (default: the owner of the parent's 2LD,
///                    e.g. guildhall.eth, which deployed the certified registry with ALL_ROLES)
contract DeviceKeeperForkTest is Test {
    uint256 constant SEPOLIA = 11155111;
    uint256 constant ROLE_SET_SUBREGISTRY = 1 << 20;
    string constant V2_TS = "../packages/ens/src/v2.ts";

    bool skipFork;
    DeviceKeeper keeper;
    IPermissionedRegistry certs;
    string certParent;
    string certLabel;
    address certOwner;
    bytes key;

    function setUp() public {
        if (block.chainid != SEPOLIA) {
            string memory rpc = vm.envOr("SEPOLIA_RPC_URL", string(""));
            if (bytes(rpc).length == 0) {
                skipFork = true;
                return;
            }
            vm.createSelectFork(rpc);
        }
        certParent = vm.envOr("CERT_PARENT", string("certified.guildhall.eth"));
        certLabel = vm.envOr("FORK_CERT_LABEL", string("alice"));
        string memory certName = string.concat(certLabel, ".", certParent);

        string memory v2 = vm.readFile(V2_TS);
        certs = IPermissionedRegistry(IUniversalHelper(_v2(v2, "universalHelper")).findParentRegistry(_dns(certName)));
        certOwner = certs.findOwner(certLabel);
        assertTrue(certOwner != address(0), "FORK_CERT_LABEL must be a live cert name");

        keeper = new DeviceKeeper(
            IUserRegistry(address(certs)), _v2(v2, "factory"), _v2(v2, "userRegistryImpl"), _v2(v2, "resolverImpl"), _dns(certParent)
        );

        address rootAdmin = vm.envOr("DEPLOYER_ADDRESS", address(0));
        if (rootAdmin == address(0)) {
            string[] memory labels = vm.split(certParent, ".");
            rootAdmin = IPermissionedRegistry(_v2(v2, "ethRegistry")).findOwner(labels[labels.length - 2]);
        }
        assertTrue(certs.hasRootRoles(ROLE_SET_SUBREGISTRY << 128, rootAdmin), "root admin lacks ROLE_SET_SUBREGISTRY admin");
        vm.prank(rootAdmin);
        certs.grantRootRoles(ROLE_SET_SUBREGISTRY, address(keeper));

        key = abi.encodePacked(bytes1(0x04), keccak256("fork-x"), keccak256("fork-y"));
    }

    function test_addAndRemoveLaptopUnderALiveCertName() public {
        vm.skip(skipFork);
        string memory certName = string.concat(certLabel, ".", certParent);
        bytes memory certDns = _dns(certName);
        address platformResolver = certs.getResolver(certLabel);
        string memory scoreBefore = _text(platformResolver, certDns, "guild.score");
        emit log_named_string("cert guild.score", scoreBefore);

        vm.prank(certOwner);
        keeper.addDevice(certLabel, "laptop", key, "localhost", true);

        address reg = keeper.registryOf(certLabel);
        assertTrue(reg != address(0));
        assertEq(certs.getSubregistry(certLabel), reg, "cert name points at its device registry");
        assertEq(IPermissionedRegistry(reg).findOwner("laptop"), certOwner);
        assertEq(IPermissionedRegistry(reg).getResolver("laptop"), keeper.deviceResolver());
        assertTrue(IPermissionedRegistry(reg).hasRootRoles(1 | (1 << 12), address(keeper)), "REGISTRAR | UNREGISTER");
        assertFalse(IPermissionedRegistry(reg).hasRootRoles(1 << 124, address(keeper)), "no upgrade role");
        assertFalse(IPermissionedRegistry(reg).hasRootRoles(1 << 128, address(keeper)), "no registrar admin");

        bytes memory laptop = _dns(string.concat("laptop.", certName));
        assertEq(laptop, keeper.deviceName(certLabel, "laptop"));
        assertEq(_data(keeper.deviceResolver(), laptop, "guild.device.pubkey"), key);
        assertEq(_text(keeper.deviceResolver(), laptop, "guild.device.rpid"), "localhost");
        assertEq(_text(keeper.deviceResolver(), laptop, "guild.device.synced"), "1");
        assertEq(keeper.devicesOf(certLabel).length, 1);

        vm.prank(certOwner);
        keeper.removeDevice(certLabel, "laptop");
        assertEq(IPermissionedRegistry(reg).findOwner("laptop"), address(0), "device name deleted");
        assertEq(_data(keeper.deviceResolver(), laptop, "guild.device.pubkey"), "");
        assertEq(_text(keeper.deviceResolver(), laptop, "guild.device.rpid"), "");
        assertEq(_text(keeper.deviceResolver(), laptop, "guild.device.synced"), "");
        assertEq(keeper.devicesOf(certLabel).length, 0);

        // Re-add after delete: the real registry lets the label be registered again.
        vm.prank(certOwner);
        keeper.addDevice(certLabel, "laptop", key, "localhost", false);
        assertEq(IPermissionedRegistry(reg).findOwner("laptop"), certOwner, "re-added");
        assertEq(_data(keeper.deviceResolver(), laptop, "guild.device.pubkey"), key);
        assertEq(_text(keeper.deviceResolver(), laptop, "guild.device.synced"), "0");
        assertEq(keeper.devicesOf(certLabel).length, 1);

        assertEq(certs.getResolver(certLabel), platformResolver, "cert name's resolver untouched");
        assertEq(_text(platformResolver, certDns, "guild.score"), scoreBefore, "cert name's guild.score unchanged");
    }

    function test_strangerCannotAddDevice() public {
        vm.skip(skipFork);
        address stranger = makeAddr("stranger");
        vm.prank(stranger);
        vm.expectRevert(DeviceKeeper.NotCertOwner.selector);
        keeper.addDevice(certLabel, "laptop", key, "localhost", true);
    }

    // ---- helpers ------------------------------------------------------------------------------------

    function _text(address resolver, bytes memory name, string memory k) internal view returns (string memory) {
        bytes memory r = IExtendedResolver(resolver).resolve(name, abi.encodeCall(IRecordReads.text, (bytes32(0), k)));
        return abi.decode(r, (string));
    }

    function _data(address resolver, bytes memory name, string memory k) internal view returns (bytes memory) {
        bytes memory r = IExtendedResolver(resolver).resolve(name, abi.encodeCall(IRecordReads.data, (bytes32(0), k)));
        return abi.decode(r, (bytes));
    }

    /// DNS wire format of a dotted name.
    function _dns(string memory name) internal pure returns (bytes memory out) {
        string[] memory labels = vm.split(name, ".");
        for (uint256 i; i < labels.length; i++) {
            out = abi.encodePacked(out, uint8(bytes(labels[i]).length), labels[i]);
        }
        out = abi.encodePacked(out, uint8(0));
    }

    /// The address after `<key>: "` in ENS_V2's address table in packages/ens/src/v2.ts.
    function _v2(string memory src, string memory k) internal pure returns (address) {
        string memory needle = string.concat("  ", k, ': "');
        uint256 at = vm.indexOf(src, needle);
        require(at != type(uint256).max, string.concat("v2.ts has no ", k));
        bytes memory s = bytes(src);
        bytes memory a = new bytes(42);
        for (uint256 i; i < 42; i++) {
            a[i] = s[at + bytes(needle).length + i];
        }
        return vm.parseAddress(string(a));
    }
}
