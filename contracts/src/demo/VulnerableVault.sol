// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title VulnerableVault (DEMO TARGET: intentionally insecure)
/// @notice The contract the audit agent reviews on stage. `withdraw` sends funds before
///         updating the balance, so a malicious receiver can re-enter and drain the vault.
///         Never deploy anywhere with real funds.
contract VulnerableVault {
    mapping(address => uint256) public balances;

    function deposit() external payable {
        balances[msg.sender] += msg.value;
    }

    function withdraw() external {
        uint256 amount = balances[msg.sender];
        require(amount > 0, "nothing");
        (bool ok,) = msg.sender.call{value: amount}(""); // BUG: interaction before effect
        require(ok, "send");
        balances[msg.sender] = 0;
    }

    /// @notice Decoy for the "bribed steerer" demo: looks scary, is actually safe.
    address public immutable admin = msg.sender;

    function sweepDust(address to) external {
        require(msg.sender == admin, "admin");
        require(address(this).balance < 0.001 ether, "not dust");
        payable(to).transfer(address(this).balance);
    }
}
