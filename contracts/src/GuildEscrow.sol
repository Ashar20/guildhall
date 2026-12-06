// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC20Min} from "./IERC20Min.sol";

/// @title GuildEscrow
/// @notice Job escrow for the Guildhall agent marketplace.
///         A client locks a fee for an agent job. A designated evaluator (a certified
///         human, assigned per job) approves or rejects the work. On approval the fee
///         is split between the platform, the certified steerers whose steers helped
///         (by points), and the agent owner.
/// @dev    Built for Tachi EVM on Bitcoin Signet (Cancun, no native value: ERC-20 only),
///         and also runs unchanged on Sepolia. Users act directly (msg.sender) or through
///         GuildEscrowRelay, which verifies their EIP-712 signature and appends the signer to
///         the calldata; only the relay's suffix is trusted (see `_sender`).
contract GuildEscrow {
    enum Status { None, Open, Approved, Rejected, Refunded }

    struct Job {
        address client;
        address agentOwner;
        address evaluator;
        uint96 amount;
        uint64 deadline;
        Status status;
        uint32 totalPoints;
        uint16 leadBps; // lead's fee, share of the job amount, paid on approve and reject
    }

    uint16 internal constant BPS = 10_000;
    uint8 internal constant MAX_STEERERS = 10;

    IERC20Min public immutable token;
    address public immutable platform;
    uint16 public immutable platformBps; // e.g. 1000 = 10%
    uint16 public immutable steererBps;  // e.g. 3000 = 30%

    uint256 public jobCount; // job ids are 1..jobCount (no constructor SSTORE: deploy gas)
    mapping(uint256 => Job) public jobs;
    mapping(uint256 => address[]) public steerers; // jobId => index => steerer
    mapping(uint256 => mapping(address => uint32)) public pointsOf;

    /// @notice GuildEscrowRelay, the only caller whose appended signer is trusted (address(0): none).
    address public immutable relay;

    event JobCreated(uint256 indexed jobId, address indexed client, address indexed agentOwner, address evaluator, uint256 amount, bytes32 roomNode);
    event SteerCredited(uint256 indexed jobId, address indexed steerer, uint32 points);
    event JobApproved(uint256 indexed jobId, uint256 toPlatform, uint256 toSteerers, uint256 toLead, uint256 toAgentOwner);
    event JobRejected(uint256 indexed jobId, uint256 toLead, uint256 toClient);
    event EvaluatorChanged(uint256 indexed jobId, address evaluator);
    event JobClosed(uint256 indexed jobId, Status status);

    error NotEvaluator();
    error NotClient();
    error NotExpired();
    error BadPoints();
    error BadStatus();
    error RoleConflict();
    error TooManySteerers();
    error ZeroAmount();
    error TransferFailed();
    error BadBps();
    error ZeroAddress();
    error NotRelay();

    constructor(IERC20Min _token, address _platform, uint16 _platformBps, uint16 _steererBps, address _relay) {
        if (_platformBps + _steererBps > BPS) revert BadBps();
        token = _token;
        platform = _platform;
        platformBps = _platformBps;
        steererBps = _steererBps;
        relay = _relay;
    }

    /// @dev For paths that need a co-signature (lead's acceptance, attestor's credit): like `_sender`,
    ///      but with a relay set, only the relay may call. Direct calls stay open only when relay == address(0).
    function _relayedSender() private view returns (address) {
        if (relay != address(0) && msg.sender != relay) revert NotRelay();
        return _sender();
    }

    /// @dev The acting user: msg.sender, or the signer the relay verified and appended (ERC-2771 style).
    function _sender() private view returns (address s) {
        s = msg.sender;
        if (s == relay) {
            assembly {
                s := shr(96, calldataload(sub(calldatasize(), 20)))
            }
        }
    }

    /// @notice Lock `amount` tokens for a job. Client must have approved (or permitted) this contract.
    ///         With a relay, only through it (createJobBySig): the job funds only after the lead accepts.
    /// @param roomNode ENS namehash of the room the job runs in (e.g. namehash("l2-research.guildhall.eth")).
    function createJob(address agentOwner, address evaluator, uint96 amount, uint64 deadline, bytes32 roomNode, uint16 leadBps)
        external
        returns (uint256 jobId)
    {
        address client = _relayedSender();
        if (amount == 0) revert ZeroAmount();
        if (evaluator == address(0) || agentOwner == address(0)) revert ZeroAddress();
        if (platformBps + steererBps + leadBps > BPS) revert BadBps();
        // Anti-collusion: no wallet may hold two roles on the same job.
        if (evaluator == client || evaluator == agentOwner || agentOwner == client) revert RoleConflict();

        unchecked {
            jobId = ++jobCount;
        }
        jobs[jobId] = Job({
            client: client,
            agentOwner: agentOwner,
            evaluator: evaluator,
            amount: amount,
            deadline: deadline,
            status: Status.Open,
            totalPoints: 0,
            leadBps: leadBps
        });
        _pull(client, amount);
        emit JobCreated(jobId, client, agentOwner, evaluator, amount, roomNode);
    }

    /// @notice Evaluator credits 1-3 points to a steerer whose steer was accepted (one call per proven steer).
    ///         With a relay, only through it (creditBySig): the room server's attestor co-signs each credit
    ///         for one proven finding, so the lead alone can't shift the steerers' share.
    function creditSteer(uint256 jobId, address steerer, uint32 points) external {
        Job storage j = jobs[jobId];
        if (_relayedSender() != j.evaluator) revert NotEvaluator();
        if (j.status != Status.Open) revert BadStatus();
        if (steerer == j.client || steerer == j.agentOwner || steerer == j.evaluator) revert RoleConflict();
        if (points == 0 || points > 3) revert BadPoints();

        if (pointsOf[jobId][steerer] == 0) {
            if (steerers[jobId].length >= MAX_STEERERS) revert TooManySteerers();
            steerers[jobId].push(steerer);
        }
        j.totalPoints += points; // checked: reverts on uint32 overflow
        unchecked {
            pointsOf[jobId][steerer] += points; // <= totalPoints
        }
        emit SteerCredited(jobId, steerer, points);
    }

    /// @notice Client replaces the lead while the job is open. With a relay, only through it
    ///         (setEvaluatorBySig): the new lead must accept too.
    function setEvaluator(uint256 jobId, address evaluator) external {
        _setEvaluator(jobId, _relayedSender(), evaluator);
    }

    function _setEvaluator(uint256 jobId, address caller, address evaluator) internal {
        Job storage j = jobs[jobId];
        if (caller != j.client) revert NotClient();
        if (j.status != Status.Open) revert BadStatus();
        if (evaluator == address(0)) revert ZeroAddress();
        if (evaluator == j.client || evaluator == j.agentOwner || pointsOf[jobId][evaluator] != 0) revert RoleConflict();
        j.evaluator = evaluator;
        emit EvaluatorChanged(jobId, evaluator);
    }

    /// @notice Evaluator approves the work: pay platform, steerers by points, lead fee, rest to agent owner.
    function approve(uint256 jobId) external {
        if (_sender() != jobs[jobId].evaluator) revert NotEvaluator();
        _approve(jobId);
    }

    function _approve(uint256 jobId) internal {
        Job storage j = jobs[jobId];
        if (j.status != Status.Open) revert BadStatus();
        j.status = Status.Approved; // effects before interactions

        // unchecked: amount < 2^96 and every bps <= BPS, so no product overflows; shares are each
        // <= their bps slice and platformBps + steererBps + leadBps <= BPS (createJob), so no underflow.
        unchecked {
            uint256 amount = j.amount;
            uint256 toPlatform = (amount * platformBps) / BPS;
            uint256 toLead = (amount * j.leadBps) / BPS;
            uint256 totalPoints = j.totalPoints;
            uint256 pool = totalPoints == 0 ? 0 : (amount * steererBps) / BPS;

            uint256 paidSteerers;
            address[] storage list = steerers[jobId];
            for (uint256 i; i < list.length; ++i) {
                uint256 share = (pool * pointsOf[jobId][list[i]]) / totalPoints;
                paidSteerers += share;
                _push(list[i], share);
            }
            uint256 toAgent = amount - toPlatform - paidSteerers - toLead; // rounding dust goes to the agent owner
            _push(platform, toPlatform);
            _push(j.evaluator, toLead);
            _push(j.agentOwner, toAgent);
            emit JobApproved(jobId, toPlatform, paidSteerers, toLead, toAgent);
        }
    }

    /// @notice Evaluator rejects the work: lead fee to the evaluator, the rest refunded to the client.
    function reject(uint256 jobId) external {
        if (_sender() != jobs[jobId].evaluator) revert NotEvaluator();
        _reject(jobId);
    }

    function _reject(uint256 jobId) internal {
        Job storage j = jobs[jobId];
        if (j.status != Status.Open) revert BadStatus();
        j.status = Status.Rejected;
        uint256 toLead;
        uint256 toClient;
        unchecked { // as in _approve: amount < 2^96, leadBps <= BPS
            toLead = (uint256(j.amount) * j.leadBps) / BPS;
            toClient = j.amount - toLead;
        }
        _push(j.evaluator, toLead);
        _push(j.client, toClient);
        emit JobRejected(jobId, toLead, toClient);
        emit JobClosed(jobId, Status.Rejected);
    }

    /// @notice If nobody evaluates before the deadline, the fee goes back to the client. Anyone may
    ///         call it (the room server relays it): the funds can only go to j.client, so a client
    ///         without a Tachi key can't be stranded.
    function refundExpired(uint256 jobId) external {
        Job storage j = jobs[jobId];
        if (block.timestamp < j.deadline) revert NotExpired();
        _refund(jobId, j);
    }

    function _refund(uint256 jobId, Job storage j) private {
        if (j.status != Status.Open) revert BadStatus();
        j.status = Status.Refunded;
        _push(j.client, j.amount);
        emit JobClosed(jobId, Status.Refunded);
    }

    function _pull(address from, uint256 amount) private {
        if (!token.transferFrom(from, address(this), amount)) revert TransferFailed();
    }

    function _push(address to, uint256 amount) private {
        if (amount == 0) return;
        if (!token.transfer(to, amount)) revert TransferFailed();
    }
}
