// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice EIP-712 messages for escrow decisions. The type strings are identical in
///         packages/steer/src/escrow.ts (ESCROW_TYPES); change both together.
/// @dev    Domain: EIP712Domain(name "Guildhall Escrow", version "1", chainId = sigChainId,
///         verifyingContract = GuildEscrowRelay, salt). See GuildEscrowRelay.

/// @dev Signed by the client. The recovered signer is the client.
struct CreateJobReq {
    address agentOwner;
    address evaluator;
    uint96 amount;
    uint64 deadline;
    bytes32 roomNode;
    uint16 leadBps;
    uint256 nonce;
    uint64 expiry;
}

/// @dev EIP-2612 permit for TestUSD, owner = client, spender = GuildEscrow.
struct PermitSig {
    uint256 value;
    uint256 deadline;
    uint8 v;
    bytes32 r;
    bytes32 s;
}

bytes32 constant CREATE_JOB_TYPEHASH = keccak256(
    "CreateJob(address agentOwner,address evaluator,uint96 amount,uint64 deadline,bytes32 roomNode,uint16 leadBps,uint256 nonce,uint64 expiry)"
);
/// @dev Signed by the lead (evaluator) to accept a job, and again by a replacement lead.
bytes32 constant ACCEPT_LEAD_TYPEHASH =
    keccak256("AcceptLead(bytes32 roomNode,address client,uint16 leadBps,uint256 nonce,uint64 expiry)");
/// @dev Signed by the client.
bytes32 constant SET_EVALUATOR_TYPEHASH =
    keccak256("SetEvaluator(uint256 jobId,address evaluator,uint256 nonce,uint64 expiry)");
/// @dev Signed by the evaluator. findingId = keccak256 of the room server's finding id string (e.g. "J12-1").
bytes32 constant CREDIT_TYPEHASH = keccak256(
    "Credit(uint256 jobId,address steerer,uint32 points,bytes32 findingId,uint256 nonce,uint64 expiry)"
);
/// @dev Signed by the relay's attestor (the room server's credit-attestor key) over the same fields, after
///      the server checked that the finding is proven and belongs to the steerer.
bytes32 constant CREDIT_ATTEST_TYPEHASH = keccak256(
    "CreditAttest(uint256 jobId,address steerer,uint32 points,bytes32 findingId,uint256 nonce,uint64 expiry)"
);
/// @dev Signed by the evaluator. approve = true pays out, false rejects.
bytes32 constant RELEASE_TYPEHASH = keccak256("Release(uint256 jobId,bool approve,uint256 nonce,uint64 expiry)");
