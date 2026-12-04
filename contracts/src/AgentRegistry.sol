// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {GuildEscrow} from "./GuildEscrow.sol";

/// @title AgentRegistry
/// @notice ERC-8004-inspired registry: agents register with an ENS name and a capability,
///         clients discover them (via events / indexer), and parties to a finished job
///         leave feedback. Link back from ENS with the ENSIP-25 text record
///         agent-registration[<ERC-7930 address of this contract>][<agentId>] = "1".
/// @dev    Not a full ERC-8004 implementation. Strings live in events, not storage, to stay
///         well under Tachi's 1,000,000 gas-per-transaction limit (deploy included).
contract AgentRegistry {
    struct Agent {
        address owner;
        uint32 jobs;
        int64 scoreSum; // sum of feedback scores (-100..100 each)
    }

    GuildEscrow public immutable escrow;
    uint256 public nextAgentId = 1;
    mapping(uint256 => Agent) public agents;
    mapping(uint256 => bytes32) public ensNamehash; // namehash of the agent's ENS name
    mapping(uint256 => mapping(address => bool)) public feedbackGiven; // jobId => sender => given

    /// @dev ensName e.g. "audit.agents.guildhall.eth", capability e.g. "security-review",
    ///      endpoint: A2A / MCP / HTTP URL (also published in ENS as agent-endpoint[...]).
    event AgentRegistered(uint256 indexed agentId, address indexed owner, bytes32 indexed node, string ensName, string capability, string endpoint);
    event FeedbackGiven(uint256 indexed agentId, uint256 indexed jobId, address indexed from, int8 score, string uri);

    error NotParty();
    error JobNotFinished();
    error WrongAgent();
    error AlreadyGiven();
    error BadScore();

    constructor(GuildEscrow _escrow) {
        escrow = _escrow;
    }

    function register(bytes32 node, string calldata ensName, string calldata capability, string calldata endpoint)
        external
        returns (uint256 agentId)
    {
        agentId = nextAgentId++;
        agents[agentId].owner = msg.sender;
        ensNamehash[agentId] = node;
        emit AgentRegistered(agentId, msg.sender, node, ensName, capability, endpoint);
    }

    /// @notice Client or evaluator of a finished job leaves feedback for the agent that did it.
    function giveFeedback(uint256 agentId, uint256 jobId, int8 score, string calldata uri) external {
        if (score < -100 || score > 100) revert BadScore();
        (address client, address agentOwner, address evaluator,,, GuildEscrow.Status status,,) = escrow.jobs(jobId);
        if (status != GuildEscrow.Status.Approved && status != GuildEscrow.Status.Rejected) revert JobNotFinished();
        if (msg.sender != client && msg.sender != evaluator) revert NotParty();
        Agent storage a = agents[agentId];
        if (a.owner != agentOwner) revert WrongAgent();
        if (feedbackGiven[jobId][msg.sender]) revert AlreadyGiven();

        feedbackGiven[jobId][msg.sender] = true;
        a.jobs += 1;
        a.scoreSum += score;
        emit FeedbackGiven(agentId, jobId, msg.sender, score, uri);
    }
}
