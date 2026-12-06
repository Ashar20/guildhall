// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {GuildEscrow} from "./GuildEscrow.sol";
import {
    CreateJobReq,
    PermitSig,
    CREATE_JOB_TYPEHASH,
    ACCEPT_LEAD_TYPEHASH,
    SET_EVALUATOR_TYPEHASH,
    CREDIT_TYPEHASH,
    CREDIT_ATTEST_TYPEHASH,
    RELEASE_TYPEHASH
} from "./EscrowSigs.sol";

interface IPermit {
    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external;
}

/// @title GuildEscrowRelay
/// @notice Signature entry points for GuildEscrow. Users sign EIP-712 with their Sepolia wallets;
///         anyone (the room server) submits here. The relay checks signature, expiry and a
///         per-signer nonce, then calls the escrow with the verified signer appended to the
///         calldata (ERC-2771 style). The escrow trusts that suffix only from this relay and
///         still enforces every role rule itself, so the submitter delivers but never decides.
/// @dev    Split out of GuildEscrow to keep each deploy under Tachi's 1,000,000 gas per tx.
///         This contract is the EIP-712 `verifyingContract` for escrow messages.
contract GuildEscrowRelay {
    GuildEscrow public escrow; // bound once by `init`
    IPermit public token;
    address private immutable deployer;
    /// @notice chainId is constructor-given (Sepolia, where users' wallets are), not block.chainid.
    bytes32 public immutable DOMAIN_SEPARATOR;
    /// @notice The room server's credit-attestor key. A credit needs its CreditAttest beside the lead's
    ///         Credit: the server signs only after checking the finding is proven and is the steerer's.
    address public immutable attestor;

    mapping(address => mapping(uint256 => bool)) public usedNonce;
    /// @notice jobId => room namehash, recorded at createJobBySig (with a relay bound, the escrow only
    ///         creates jobs through it). A replacement lead accepts for this room.
    mapping(uint256 => bytes32) public roomOf;
    /// @notice jobId => findingId (keccak256 of the server's finding id) => credited. Once per finding.
    mapping(uint256 => mapping(bytes32 => bool)) public creditedFinding;

    error BadSig();
    error Expired();
    error NonceUsed();
    error NotDeployer();
    error AlreadyCredited();

    /// @dev Deploy order: relay, then GuildEscrow(..., relay), then relay.init(escrow).
    /// @param _attestor the room server's credit-attestor address (CREDIT_ATTESTOR_KEY).
    constructor(uint256 sigChainId, bytes32 domainSalt, address _attestor) {
        deployer = msg.sender;
        attestor = _attestor;
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)"),
                keccak256("Guildhall Escrow"),
                keccak256("1"),
                sigChainId,
                address(this),
                domainSalt
            )
        );
    }

    /// @notice Bind the escrow, once, by the deployer. The escrow should name this relay as its
    ///         `relay` (checked in script/Deploy.s.sol, not here, to save code size); if it doesn't,
    ///         the escrow ignores the appended signer and every *BySig call reverts.
    function init(GuildEscrow _escrow) external {
        if (msg.sender != deployer || address(escrow) != address(0)) revert NotDeployer();
        escrow = _escrow;
        token = IPermit(address(uint160(_escrowWord(abi.encodeWithSelector(_escrow.token.selector), 0))));
    }

    /// @notice Lock a job's fee: client's CreateJob + TestUSD permit, and the named lead's AcceptLead.
    function createJobBySig(
        CreateJobReq calldata req,
        bytes calldata clientSig,
        PermitSig calldata permit,
        bytes calldata leadSig,
        uint256 leadNonce,
        uint64 leadExpiry
    ) external returns (uint256 jobId) {
        address client = _signer(keccak256(abi.encode(CREATE_JOB_TYPEHASH, req)), req.nonce, req.expiry, clientSig);
        _expect(req.evaluator, _acceptHash(req.roomNode, client, req.leadBps, leadNonce, leadExpiry), leadNonce, leadExpiry, leadSig);
        // A permit someone already submitted must not block the job; transferFrom checks the allowance.
        // (a low-level call instead of try/catch: smaller code, same effect)
        (bool permitted,) = address(token).call(
            abi.encodeCall(IPermit.permit, (client, address(escrow), permit.value, permit.deadline, permit.v, permit.r, permit.s))
        );
        permitted; // ignored on purpose
        jobId = abi.decode(_call(_createJobCall(req), client), (uint256));
        roomOf[jobId] = req.roomNode;
    }

    /// @notice Client replaces the lead; the new lead must sign AcceptLead for this room, client and fee.
    function setEvaluatorBySig(
        uint256 jobId,
        address evaluator,
        uint256 nonce,
        uint64 expiry,
        bytes calldata clientSig,
        uint256 leadNonce,
        uint64 leadExpiry,
        bytes calldata leadSig
    ) external {
        address client = _acceptForJob(jobId, evaluator, leadNonce, leadExpiry, leadSig);
        _expect(client, keccak256(abi.encode(SET_EVALUATOR_TYPEHASH, jobId, evaluator, nonce, expiry)), nonce, expiry, clientSig);
        _call(abi.encodeCall(GuildEscrow.setEvaluator, (jobId, evaluator)), client);
    }

    /// @notice Evaluator credits points to a steerer for one finding; the attestor co-signs the same
    ///         fields (CreditAttest). Each finding is credited once per job. Both signers burn `nonce`.
    function creditBySig(
        uint256 jobId,
        address steerer,
        uint32 points,
        bytes32 findingId,
        uint256 nonce,
        uint64 expiry,
        bytes calldata leadSig,
        bytes calldata attestorSig
    ) external {
        if (creditedFinding[jobId][findingId]) revert AlreadyCredited();
        creditedFinding[jobId][findingId] = true;
        address evaluator = _evaluator(jobId);
        _expectCredit(
            evaluator,
            abi.encode(CREDIT_TYPEHASH, jobId, steerer, points, findingId, nonce, expiry),
            nonce,
            expiry,
            leadSig,
            attestorSig
        );
        _call(abi.encodeCall(GuildEscrow.creditSteer, (jobId, steerer, points)), evaluator);
    }

    /// @dev `m` is the lead's abi-encoded Credit; the attestor's CreditAttest differs only in the
    ///      typehash (the first word), so the same buffer is reused (code size).
    function _expectCredit(
        address lead,
        bytes memory m,
        uint256 nonce,
        uint64 expiry,
        bytes calldata leadSig,
        bytes calldata attestorSig
    ) private {
        _expect(lead, keccak256(m), nonce, expiry, leadSig);
        bytes32 attestType = CREDIT_ATTEST_TYPEHASH;
        assembly ("memory-safe") {
            mstore(add(m, 32), attestType)
        }
        _expect(attestor, keccak256(m), nonce, expiry, attestorSig);
    }

    /// @notice Evaluator approves (pays out) or rejects (lead fee, rest refunded) the job.
    function releaseBySig(uint256 jobId, bool approve, uint256 nonce, uint64 expiry, bytes calldata sig) external {
        address evaluator = _evaluator(jobId);
        _expect(evaluator, keccak256(abi.encode(RELEASE_TYPEHASH, jobId, approve, nonce, expiry)), nonce, expiry, sig);
        _call(
            abi.encodeWithSelector(approve ? GuildEscrow.approve.selector : GuildEscrow.reject.selector, jobId),
            evaluator
        );
    }

    /// @dev Checks the new lead's AcceptLead against the job's room, client and fee; returns the client.
    function _acceptForJob(uint256 jobId, address lead, uint256 nonce, uint64 expiry, bytes calldata sig)
        private
        returns (address client)
    {
        client = address(uint160(_jobWord(jobId, 0)));
        _expect(lead, _acceptHash(roomOf[jobId], client, uint16(_jobWord(jobId, 7)), nonce, expiry), nonce, expiry, sig);
    }

    function _acceptHash(bytes32 roomNode, address client, uint16 leadBps, uint256 nonce, uint64 expiry)
        private
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(ACCEPT_LEAD_TYPEHASH, roomNode, client, leadBps, nonce, expiry));
    }

    function _createJobCall(CreateJobReq calldata req) private pure returns (bytes memory) {
        return abi.encodeCall(
            GuildEscrow.createJob, (req.agentOwner, req.evaluator, req.amount, req.deadline, req.roomNode, req.leadBps)
        );
    }

    function _evaluator(uint256 jobId) private view returns (address) {
        return address(uint160(_jobWord(jobId, 2)));
    }

    /// @dev Word `i` of escrow.jobs(jobId): 0 client, 2 evaluator, 7 leadBps.
    function _jobWord(uint256 jobId, uint256 i) private view returns (uint256) {
        return _escrowWord(abi.encodeWithSelector(bytes4(keccak256("jobs(uint256)")), jobId), i);
    }

    /// @dev Word `i` of an escrow view's return data, read raw instead of ABI-decoding: the escrow is
    ///      ours, and the decoders cost deploy bytes (Tachi cap).
    function _escrowWord(bytes memory data, uint256 i) private view returns (uint256 w) {
        address e = address(escrow);
        assembly ("memory-safe") {
            if iszero(staticcall(gas(), e, add(data, 32), mload(data), 0, 0)) { revert(0, 0) }
            returndatacopy(0, shl(5, i), 32) // reverts past the end of the return data (e.g. no escrow bound yet)
            w := mload(0)
        }
    }

    function _expect(address expected, bytes32 structHash, uint256 nonce, uint64 expiry, bytes calldata sig) private {
        if (_signer(structHash, nonce, expiry, sig) != expected) revert BadSig();
    }

    /// @dev Checks expiry, recovers the signer (65-byte r,s,v, low s), and burns (signer, nonce).
    function _signer(bytes32 structHash, uint256 nonce, uint64 expiry, bytes calldata sig) private returns (address s) {
        if (block.timestamp > expiry) revert Expired();
        if (sig.length != 65) revert BadSig();
        bytes32 r;
        bytes32 sv;
        uint8 v;
        assembly ("memory-safe") { // length checked above; raw reads instead of bounds-checked slices (code size)
            r := calldataload(sig.offset)
            sv := calldataload(add(sig.offset, 32))
            v := byte(0, calldataload(add(sig.offset, 64)))
        }
        if (uint256(sv) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) revert BadSig();
        s = ecrecover(keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash)), v, r, sv);
        if (s == address(0)) revert BadSig();
        if (usedNonce[s][nonce]) revert NonceUsed();
        usedNonce[s][nonce] = true;
    }

    /// @dev Calls the escrow with `signer` appended; bubbles the escrow's revert data.
    function _call(bytes memory data, address signer) private returns (bytes memory ret) {
        bool ok;
        (ok, ret) = address(escrow).call(abi.encodePacked(data, signer));
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}
