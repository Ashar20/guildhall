// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title SafeVault (DEMO CONTROL)
/// @notice Same interface as VulnerableVault, but follows checks-effects-interactions.
///         The agent should report it clean: this shows it doesn't raise false alarms.
contract SafeVault {
    mapping(address => uint256) public balances;

    function deposit() external payable {
        balances[msg.sender] += msg.value;
    }

    function withdraw() external {
        uint256 amount = balances[msg.sender];
        require(amount > 0, "nothing");
        balances[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "send");
    }
}
