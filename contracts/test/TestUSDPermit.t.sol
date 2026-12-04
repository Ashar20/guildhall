// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {TestUSD} from "../src/TestUSD.sol";

contract TestUSDPermitTest is Test {
    uint256 constant SIG_CHAIN = 11155111;
    bytes32 constant SALT = keccak256("sepolia");
    bytes32 constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    bytes32 constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)");

    TestUSD usd;
    uint256 ownerKey = 0xA11CE;
    address owner;
    address spender = address(0xBEEF);

    function setUp() public {
        usd = new TestUSD(SIG_CHAIN, SALT);
        owner = vm.addr(ownerKey);
    }

    function _digest(uint256 chainId, address o, address s, uint256 value, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("Guildhall Test USD"), keccak256("1"), chainId, address(usd), SALT)
        );
        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, o, s, value, nonce, deadline));
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function _sign(uint256 key, uint256 value, uint256 nonce, uint256 deadline)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        (v, r, s) = vm.sign(key, _digest(SIG_CHAIN, owner, spender, value, nonce, deadline));
    }

    function test_permitSetsAllowance() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _sign(ownerKey, 500e6, 0, deadline);
        usd.permit(owner, spender, 500e6, deadline, v, r, s);
        assertEq(usd.allowance(owner, spender), 500e6);
        assertEq(usd.nonces(owner), 1);
    }

    function test_revert_permitReplay() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _sign(ownerKey, 500e6, 0, deadline);
        usd.permit(owner, spender, 500e6, deadline, v, r, s);
        vm.expectRevert();
        usd.permit(owner, spender, 500e6, deadline, v, r, s);
    }

    function test_revert_permitExpired() public {
        vm.warp(1000);
        uint256 deadline = block.timestamp - 1;
        (uint8 v, bytes32 r, bytes32 s) = _sign(ownerKey, 500e6, 0, deadline);
        vm.expectRevert();
        usd.permit(owner, spender, 500e6, deadline, v, r, s);
    }

    function test_revert_permitWrongSigner() public {
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = _sign(0xB0B, 500e6, 0, deadline);
        vm.expectRevert();
        usd.permit(owner, spender, 500e6, deadline, v, r, s);
    }

    function test_domainUsesGivenChainIdNotBlockChainId() public {
        assertEq(block.chainid, 31337);
        uint256 deadline = block.timestamp + 1 hours;
        // a signature over the real block.chainid must NOT work
        (uint8 v0, bytes32 r0, bytes32 s0) = vm.sign(ownerKey, _digest(block.chainid, owner, spender, 1e6, 0, deadline));
        vm.expectRevert();
        usd.permit(owner, spender, 1e6, deadline, v0, r0, s0);
        // the given chain id works
        (uint8 v, bytes32 r, bytes32 s) = _sign(ownerKey, 1e6, 0, deadline);
        usd.permit(owner, spender, 1e6, deadline, v, r, s);
        assertEq(usd.allowance(owner, spender), 1e6);
        assertEq(
            usd.DOMAIN_SEPARATOR(),
            keccak256(
                abi.encode(
                    DOMAIN_TYPEHASH, keccak256("Guildhall Test USD"), keccak256("1"), SIG_CHAIN, address(usd), SALT
                )
            )
        );
    }
}
