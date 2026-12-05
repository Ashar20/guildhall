// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {DeviceKeeper} from "../src/DeviceKeeper.sol";
import {IUserRegistry, RootGrant} from "../src/ENSv2.sol";
import {MockPermissionedRegistry, MockDataResolver, MockFactory} from "./mocks/ENSv2Mocks.sol";

contract DeviceKeeperTest is Test {
    // DNS wire format of "certified.guildhall.eth"
    bytes constant PARENT = hex"09636572746966696564096775696c6468616c6c0365746800";
    // "laptop.alice.certified.guildhall.eth"
    bytes constant LAPTOP = hex"066c6170746f7005616c69636509636572746966696564096775696c6468616c6c0365746800";

    uint256 constant ROLE_REGISTRAR = 1 << 0;
    uint256 constant ROLE_UNREGISTER = 1 << 12;
    uint256 constant ROLE_SET_SUBREGISTRY = 1 << 20;
    uint256 constant ALL_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111;

    MockPermissionedRegistry certs;
    MockFactory factory;
    DeviceKeeper keeper;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address rando = makeAddr("rando");
    bytes key;

    event DeviceAdded(string certLabel, string deviceLabel, address indexed owner);
    event DeviceRemoved(string certLabel, string deviceLabel, address indexed owner);

    function setUp() public {
        certs = new MockPermissionedRegistry();
        certs.setRootRoles(address(this), ROLE_REGISTRAR | ROLE_UNREGISTER);
        certs.register("alice", alice, address(0), address(0), 0, type(uint64).max);
        factory = new MockFactory();
        keeper = new DeviceKeeper(IUserRegistry(address(certs)), address(factory), factory.registryImpl(), factory.resolverImpl(), PARENT);
        certs.setRootRoles(address(keeper), ROLE_SET_SUBREGISTRY);
        key = _key(1);
    }

    function _key(uint256 seed) internal pure returns (bytes memory) {
        return abi.encodePacked(bytes1(0x04), keccak256(abi.encode(seed, "x")), keccak256(abi.encode(seed, "y")));
    }

    function _add(string memory device) internal {
        vm.prank(alice);
        keeper.addDevice("alice", device, key, "localhost", true);
    }

    // ---- constructor --------------------------------------------------------------------------------

    function test_constructorDeploysItsOwnResolverWithKeeperAsAdmin() public view {
        MockDataResolver r = MockDataResolver(keeper.deviceResolver());
        assertEq(address(r), factory.lastProxy());
        assertEq(factory.lastImpl(), factory.resolverImpl());
        assertTrue(r.initialized());
        assertEq(r.rootRoles(address(keeper)), ALL_ROLES, "keeper is the resolver's admin");
        assertEq(r.initCalls(), 0);
        assertEq(factory.lastSalt(), uint256(keccak256(abi.encode(keccak256("OwnedResolver"), address(keeper), uint256(0)))));
        assertEq(keeper.MAX_DEVICES(), 8);
    }

    // ---- addDevice ----------------------------------------------------------------------------------

    function test_firstDeviceDeploysRegistryAttachesItAndMintsTheDevice() public {
        _add("laptop");
        address reg = keeper.registryOf("alice");
        assertTrue(reg != address(0));
        assertEq(factory.lastProxy(), reg);
        assertEq(factory.lastImpl(), factory.registryImpl());
        bytes32 certNode = keccak256(abi.encodePacked(_parentNode(), keccak256("alice")));
        assertEq(factory.lastSalt(), uint256(keccak256(abi.encode(keccak256("DeviceRegistry"), certNode, alice))));
        RootGrant[] memory grants = new RootGrant[](1);
        grants[0] = RootGrant(address(keeper), ROLE_REGISTRAR | ROLE_UNREGISTER);
        assertEq(factory.lastInit(), abi.encodeWithSignature("initialize((address,uint256)[])", grants));
        assertEq(MockPermissionedRegistry(reg).rootRoles(address(keeper)), ROLE_REGISTRAR | ROLE_UNREGISTER, "no upgrade, no admin");

        assertEq(certs.getSubregistry("alice"), reg, "cert name points at its device registry");
        assertEq(MockPermissionedRegistry(reg).findOwner("laptop"), alice);
        assertEq(MockPermissionedRegistry(reg).getResolver("laptop"), keeper.deviceResolver());

        MockDataResolver r = MockDataResolver(keeper.deviceResolver());
        assertEq(r.datas(LAPTOP, "guild.device.pubkey"), key);
        assertEq(r.texts(LAPTOP, "guild.device.rpid"), "localhost");
        assertEq(r.texts(LAPTOP, "guild.device.synced"), "1");
    }

    function test_unsyncedDeviceWritesZero() public {
        vm.prank(alice);
        keeper.addDevice("alice", "laptop", key, "localhost", false);
        assertEq(MockDataResolver(keeper.deviceResolver()).texts(LAPTOP, "guild.device.synced"), "0");
    }

    function test_secondDeviceReusesTheRegistry() public {
        _add("laptop");
        address reg = keeper.registryOf("alice");
        uint256 deploys = factory.deploys();
        _add("phone");
        assertEq(keeper.registryOf("alice"), reg);
        assertEq(factory.deploys(), deploys, "no second registry");
        assertEq(MockPermissionedRegistry(reg).findOwner("phone"), alice);
    }

    function test_nonOwnerReverts() public {
        vm.prank(rando);
        vm.expectRevert(DeviceKeeper.NotCertOwner.selector);
        keeper.addDevice("alice", "laptop", key, "localhost", true);

        vm.prank(alice);
        vm.expectRevert(DeviceKeeper.NotCertOwner.selector);
        keeper.addDevice("nobody", "laptop", key, "localhost", true);

        _add("laptop");
        vm.prank(rando);
        vm.expectRevert(DeviceKeeper.NotCertOwner.selector);
        keeper.removeDevice("alice", "laptop");
    }

    function test_invalidLabelReverts() public {
        string[4] memory bad = ["ab", "Laptop", "lap.top", "ab--cd"];
        for (uint256 i; i < bad.length; i++) {
            vm.prank(alice);
            vm.expectRevert(abi.encodeWithSelector(DeviceKeeper.InvalidLabel.selector, bad[i]));
            keeper.addDevice("alice", bad[i], key, "localhost", true);
        }
    }

    function test_ninthDeviceReverts() public {
        for (uint256 i; i < 8; i++) {
            _add(string.concat("dev", vm.toString(i)));
        }
        vm.prank(alice);
        vm.expectRevert(DeviceKeeper.TooManyDevices.selector);
        keeper.addDevice("alice", "dev8", key, "localhost", true);
    }

    function test_duplicateReverts() public {
        _add("laptop");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(DeviceKeeper.DeviceExists.selector, "laptop"));
        keeper.addDevice("alice", "laptop", key, "localhost", true);
    }

    function test_badPubkeyReverts() public {
        bytes[3] memory bad = [
            abi.encodePacked(bytes1(0x04), bytes32(uint256(1)), bytes31(uint248(2))), // 64 bytes
            abi.encodePacked(bytes1(0x02), bytes32(uint256(1)), bytes32(uint256(2))), // wrong prefix
            abi.encodePacked(bytes1(0x04), bytes32(uint256(1)), bytes32(uint256(2)), bytes1(0x00)) // 66 bytes
        ];
        for (uint256 i; i < bad.length; i++) {
            vm.prank(alice);
            vm.expectRevert(DeviceKeeper.BadPubkey.selector);
            keeper.addDevice("alice", "laptop", bad[i], "localhost", true);
        }
    }

    function test_addEmitsDeviceAdded() public {
        vm.expectEmit(true, true, true, true, address(keeper));
        emit DeviceAdded("alice", "laptop", alice);
        _add("laptop");
    }

    // ---- removeDevice -------------------------------------------------------------------------------

    function test_removeUnregistersAndClearsRecords() public {
        _add("laptop");
        address reg = keeper.registryOf("alice");
        vm.expectEmit(true, true, true, true, address(keeper));
        emit DeviceRemoved("alice", "laptop", alice);
        vm.prank(alice);
        keeper.removeDevice("alice", "laptop");

        assertEq(MockPermissionedRegistry(reg).findOwner("laptop"), address(0));
        MockDataResolver r = MockDataResolver(keeper.deviceResolver());
        assertEq(r.datas(LAPTOP, "guild.device.pubkey"), "");
        assertEq(r.texts(LAPTOP, "guild.device.rpid"), "");
        assertEq(r.texts(LAPTOP, "guild.device.synced"), "");
        assertEq(keeper.devicesOf("alice").length, 0);
        assertEq(certs.getSubregistry("alice"), reg, "the registry stays attached");
    }

    function test_removeUnknownReverts() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(DeviceKeeper.NoSuchDevice.selector, "laptop"));
        keeper.removeDevice("alice", "laptop");

        _add("phone");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(DeviceKeeper.NoSuchDevice.selector, "laptop"));
        keeper.removeDevice("alice", "laptop");
    }

    function test_readdAfterRemove() public {
        _add("laptop");
        vm.prank(alice);
        keeper.removeDevice("alice", "laptop");
        _add("laptop");
        assertEq(MockPermissionedRegistry(keeper.registryOf("alice")).findOwner("laptop"), alice);
        assertEq(keeper.devicesOf("alice").length, 1);
    }

    function test_devicesOfKeepsAddOrderAndDropsRemoved() public {
        _add("laptop");
        _add("phone");
        _add("tablet");
        _add("desk");
        vm.prank(alice);
        keeper.removeDevice("alice", "laptop");
        vm.prank(alice);
        keeper.removeDevice("alice", "tablet");
        string[] memory d = keeper.devicesOf("alice");
        assertEq(d.length, 2);
        assertEq(d[0], "phone");
        assertEq(d[1], "desk");
    }

    // ---- ownership ----------------------------------------------------------------------------------

    function test_reissuedCertStartsWithNoDevices() public {
        _add("laptop");
        address oldReg = keeper.registryOf("alice");
        certs.unregister(certs.findTokenId("alice"));
        assertEq(keeper.registryOf("alice"), address(0), "no current owner");
        assertEq(keeper.devicesOf("alice").length, 0);

        certs.register("alice", bob, address(0), address(0), 0, type(uint64).max);
        assertEq(keeper.registryOf("alice"), address(0), "bob has none yet");
        assertEq(keeper.devicesOf("alice").length, 0);

        vm.prank(bob);
        keeper.addDevice("alice", "laptop", key, "localhost", true);
        address newReg = keeper.registryOf("alice");
        assertTrue(newReg != oldReg, "a fresh registry for the new owner");
        assertEq(certs.getSubregistry("alice"), newReg);
        assertEq(MockPermissionedRegistry(newReg).findOwner("laptop"), bob);
    }

    function test_sameOwnerReissueReattachesTheirRegistry() public {
        _add("laptop");
        address reg = keeper.registryOf("alice");
        certs.unregister(certs.findTokenId("alice"));
        certs.register("alice", alice, address(0), address(0), 0, type(uint64).max);
        assertEq(certs.getSubregistry("alice"), address(0));
        _add("phone");
        assertEq(certs.getSubregistry("alice"), reg, "re-attached on the next add");
    }

    function test_reentrantOwnerCannotPassTheCap() public {
        ReentrantOwner evil = new ReentrantOwner(keeper, key);
        certs.register("evil", address(evil), address(0), address(0), 0, type(uint64).max);
        for (uint256 i; i < 7; i++) {
            evil.add(string.concat("dev", vm.toString(i)));
        }
        evil.armReentry("dev9");
        evil.add("dev7"); // the 8th; its mint hook re-enters addDevice("dev9")

        assertTrue(evil.reentered());
        assertEq(evil.reentryError(), abi.encodeWithSelector(DeviceKeeper.TooManyDevices.selector), "re-entry hits the cap");
        string[] memory d = keeper.devicesOf("evil");
        assertEq(d.length, 8);
        assertEq(d[7], "dev7");
        assertEq(MockPermissionedRegistry(keeper.registryOf("evil")).findOwner("dev9"), address(0));
    }

    function _parentNode() internal pure returns (bytes32 node) {
        node = keccak256(abi.encodePacked(bytes32(0), keccak256("eth")));
        node = keccak256(abi.encodePacked(node, keccak256("guildhall")));
        node = keccak256(abi.encodePacked(node, keccak256("certified")));
    }
}

/// A contract cert owner whose ERC1155 receive hook re-enters addDevice once.
contract ReentrantOwner {
    DeviceKeeper immutable keeper;
    bytes key;
    string pending;
    bool public reentered;
    bytes public reentryError;

    constructor(DeviceKeeper keeper_, bytes memory key_) {
        keeper = keeper_;
        key = key_;
    }

    function add(string calldata device) external {
        keeper.addDevice("evil", device, key, "localhost", true);
    }

    function armReentry(string calldata device) external {
        pending = device;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external returns (bytes4) {
        if (bytes(pending).length > 0 && !reentered) {
            reentered = true;
            try keeper.addDevice("evil", pending, key, "localhost", true) {}
            catch (bytes memory err) {
                reentryError = err;
            }
        }
        return this.onERC1155Received.selector;
    }
}
