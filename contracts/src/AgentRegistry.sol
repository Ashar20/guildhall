// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {GuildEscrow} from "./GuildEscrow.sol";

/// @dev EIP-712 feedback, signed by the job's client or evaluator. The type string is identical in
///      packages/steer/src/escrow.ts (FEEDBACK_TYPES); change both together. uriHash = keccak256(bytes(uri)).
///      Domain: EIP712Domain(name "AgentRegistry", version "1", chainId = sigChainId, verifyingContract =
///      this registry, salt), the same convention as GuildEscrowRelay.
bytes32 constant FEEDBACK_TYPEHASH =
    keccak256("Feedback(uint256 agentId,uint256 jobId,int8 score,bytes32 uriHash,uint256 nonce,uint64 expiry)");

/// @title AgentRegistry
/// @notice ERC-8004-inspired registry: agents register with an ENS name and a capability,
///         clients discover them (via events / indexer), and parties to a finished job
///         leave feedback, directly or through a signature anyone may submit (giveFeedbackBySig:
///         users sign EIP-712 with their Sepolia wallets, the room server relays). Link back from ENS with the ENSIP-25 text record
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
    mapping(uint256 => mapping(address => bool)) public feedbackGiven; // jobId => party => given
    /// @notice signer => nonce => used. Random single-use nonces, one space per signer (as GuildEscrowRelay).
    mapping(address => mapping(uint256 => bool)) public usedNonce;
    /// @notice chainId is constructor-given (Sepolia, where users' wallets are), not block.chainid.
    bytes32 public immutable DOMAIN_SEPARATOR;

    /// @dev ensName e.g. "audit.agents.guildhall.eth", capability e.g. "security-review",
    ///      endpoint: A2A / MCP / HTTP URL (also published in ENS as agent-endpoint[...]).
    event AgentRegistered(uint256 indexed agentId, address indexed owner, bytes32 indexed node, string ensName, string capability, string endpoint);
    event FeedbackGiven(uint256 indexed agentId, uint256 indexed jobId, address indexed from, int8 score, string uri);

    error NotParty();
    error JobNotFinished();
    error WrongAgent();
    error AlreadyGiven();
    error BadScore();
    error BadSig();
    error Expired();
    error NonceUsed();

    constructor(GuildEscrow _escrow, uint256 sigChainId, bytes32 domainSalt) {
        escrow = _escrow;
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)"),
                keccak256("AgentRegistry"),
                keccak256("1"),
                sigChainId,
                address(this),
                domainSalt
            )
        );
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
        _feedback(msg.sender, agentId, jobId, score, uri);
    }

    /// @notice Same as giveFeedback, for the party that signed `Feedback`; anyone may submit it.
    ///         Checks expiry, recovers the signer (65-byte r,s,v, low s) and burns (signer, nonce).
    function giveFeedbackBySig(
        uint256 agentId,
        uint256 jobId,
        int8 score,
        string calldata uri,
        uint256 nonce,
        uint64 expiry,
        bytes calldata sig
    ) external {
        if (block.timestamp > expiry) revert Expired();
        if (sig.length != 65) revert BadSig();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 sv = bytes32(sig[32:64]);
        if (uint256(sv) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) revert BadSig();
        bytes32 structHash =
            keccak256(abi.encode(FEEDBACK_TYPEHASH, agentId, jobId, score, keccak256(bytes(uri)), nonce, expiry));
        address signer =
            ecrecover(keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash)), uint8(sig[64]), r, sv);
        if (signer == address(0)) revert BadSig();
        if (usedNonce[signer][nonce]) revert NonceUsed();
        usedNonce[signer][nonce] = true;
        _feedback(signer, agentId, jobId, score, uri);
    }

    /// @dev `from` must be the client or evaluator of an Approved/Rejected job done by this agent's owner; once per job.
    function _feedback(address from, uint256 agentId, uint256 jobId, int8 score, string calldata uri) private {
        if (score < -100 || score > 100) revert BadScore();
        (address client, address agentOwner, address evaluator,,, GuildEscrow.Status status,,) = escrow.jobs(jobId);
        if (status != GuildEscrow.Status.Approved && status != GuildEscrow.Status.Rejected) revert JobNotFinished();
        if (from != client && from != evaluator) revert NotParty();
        Agent storage a = agents[agentId];
        if (a.owner != agentOwner) revert WrongAgent();
        if (feedbackGiven[jobId][from]) revert AlreadyGiven();

        feedbackGiven[jobId][from] = true;
        a.jobs += 1;
        a.scoreSum += score;
        emit FeedbackGiven(agentId, jobId, from, score, uri);
    }
}
