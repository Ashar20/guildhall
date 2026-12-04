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
///         and also runs unchanged on Sepolia.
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

    uint16 public constant BPS = 10_000;
    uint8 public constant MAX_STEERERS = 10;

    IERC20Min public immutable token;
    address public immutable platform;
    uint16 public immutable platformBps; // e.g. 1000 = 10%
    uint16 public immutable steererBps;  // e.g. 3000 = 30%

    uint256 public nextJobId = 1;
    mapping(uint256 => Job) public jobs;
    mapping(uint256 => address[]) public steerers; // jobId => index => steerer
    mapping(uint256 => mapping(address => uint32)) public pointsOf;

    event JobCreated(uint256 indexed jobId, address indexed client, address indexed agentOwner, address evaluator, uint256 amount, bytes32 roomNode);
    event SteerCredited(uint256 indexed jobId, address indexed steerer, uint32 points);
    event JobApproved(uint256 indexed jobId, uint256 toPlatform, uint256 toSteerers, uint256 toLead, uint256 toAgentOwner);
    event JobRejected(uint256 indexed jobId, uint256 toLead, uint256 toClient);
    event EvaluatorChanged(uint256 indexed jobId, address evaluator);
    event JobClosed(uint256 indexed jobId, Status status);

    error NotEvaluator();
    error NotClient(); // also: deadline not reached
    error BadStatus();
    error RoleConflict();
    error TooManySteerers();
    error ZeroAmount();
    error TransferFailed();
    error BadBps();

    constructor(IERC20Min _token, address _platform, uint16 _platformBps, uint16 _steererBps) {
        require(_platformBps + _steererBps <= BPS, "bps");
        token = _token;
        platform = _platform;
        platformBps = _platformBps;
        steererBps = _steererBps;
    }

    /// @notice Lock `amount` tokens for a job. Caller must have approved this contract.
    /// @param roomNode ENS namehash of the room the job runs in (e.g. namehash("l2-research.guildhall.eth")).
    function createJob(address agentOwner, address evaluator, uint96 amount, uint64 deadline, bytes32 roomNode, uint16 leadBps)
        external
        returns (uint256 jobId)
    {
        if (amount == 0) revert ZeroAmount();
        if (platformBps + steererBps + leadBps > BPS) revert BadBps();
        // Anti-collusion: no wallet may hold two roles on the same job.
        if (evaluator == msg.sender || evaluator == agentOwner || agentOwner == msg.sender) revert RoleConflict();

        jobId = nextJobId++;
        jobs[jobId] = Job({
            client: msg.sender,
            agentOwner: agentOwner,
            evaluator: evaluator,
            amount: amount,
            deadline: deadline,
            status: Status.Open,
            totalPoints: 0,
            leadBps: leadBps
        });
        _pull(msg.sender, amount);
        emit JobCreated(jobId, msg.sender, agentOwner, evaluator, amount, roomNode);
    }

    /// @notice Evaluator credits points to a steerer whose steer was accepted.
    function creditSteer(uint256 jobId, address steerer, uint32 points) external {
        Job storage j = jobs[jobId];
        if (msg.sender != j.evaluator) revert NotEvaluator();
        if (j.status != Status.Open) revert BadStatus();
        if (steerer == j.client || steerer == j.agentOwner || steerer == j.evaluator) revert RoleConflict();

        if (pointsOf[jobId][steerer] == 0) {
            if (steerers[jobId].length >= MAX_STEERERS) revert TooManySteerers();
            steerers[jobId].push(steerer);
        }
        pointsOf[jobId][steerer] += points;
        j.totalPoints += points;
        emit SteerCredited(jobId, steerer, points);
    }

    /// @notice Client replaces the lead while the job is open.
    function setEvaluator(uint256 jobId, address evaluator) external {
        _setEvaluator(jobId, msg.sender, evaluator);
    }

    function _setEvaluator(uint256 jobId, address caller, address evaluator) internal {
        Job storage j = jobs[jobId];
        if (caller != j.client) revert NotClient();
        if (j.status != Status.Open) revert BadStatus();
        if (evaluator == j.client || evaluator == j.agentOwner || pointsOf[jobId][evaluator] != 0) revert RoleConflict();
        j.evaluator = evaluator;
        emit EvaluatorChanged(jobId, evaluator);
    }

    /// @notice Evaluator approves the work: pay platform, steerers by points, lead fee, rest to agent owner.
    function approve(uint256 jobId) external {
        if (msg.sender != jobs[jobId].evaluator) revert NotEvaluator();
        _approve(jobId);
    }

    function _approve(uint256 jobId) internal {
        Job storage j = jobs[jobId];
        if (j.status != Status.Open) revert BadStatus();
        j.status = Status.Approved; // effects before interactions

        uint256 amount = j.amount;
        uint256 toPlatform = (amount * platformBps) / BPS;
        uint256 toLead = (amount * j.leadBps) / BPS;
        uint256 pool = j.totalPoints == 0 ? 0 : (amount * steererBps) / BPS;

        uint256 paidSteerers;
        address[] storage list = steerers[jobId];
        for (uint256 i; i < list.length; ++i) {
            uint256 share = (pool * pointsOf[jobId][list[i]]) / j.totalPoints;
            paidSteerers += share;
            _push(list[i], share);
        }
        uint256 toAgent = amount - toPlatform - paidSteerers - toLead; // rounding dust goes to the agent owner
        _push(platform, toPlatform);
        _push(j.evaluator, toLead);
        _push(j.agentOwner, toAgent);
        emit JobApproved(jobId, toPlatform, paidSteerers, toLead, toAgent);
    }

    /// @notice Evaluator rejects the work: lead fee to the evaluator, the rest refunded to the client.
    function reject(uint256 jobId) external {
        if (msg.sender != jobs[jobId].evaluator) revert NotEvaluator();
        _reject(jobId);
    }

    function _reject(uint256 jobId) internal {
        Job storage j = jobs[jobId];
        if (j.status != Status.Open) revert BadStatus();
        j.status = Status.Rejected;
        uint256 toLead = (uint256(j.amount) * j.leadBps) / BPS;
        uint256 toClient = j.amount - toLead;
        _push(j.evaluator, toLead);
        _push(j.client, toClient);
        emit JobRejected(jobId, toLead, toClient);
        emit JobClosed(jobId, Status.Rejected);
    }

    /// @notice If nobody evaluates before the deadline, the client takes the fee back.
    function refundExpired(uint256 jobId) external {
        Job storage j = jobs[jobId];
        if (msg.sender != j.client || block.timestamp < j.deadline) revert NotClient();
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
