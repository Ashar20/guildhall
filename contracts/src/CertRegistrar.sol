// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {
    IUserRegistry,
    IPermissionedResolver,
    IExtendedResolver,
    ITextResolver,
    SubnameLabels,
    DnsNames
} from "./ENSv2.sol";

/// @notice Vouched steerer registration: a wallet mints `<label>.certified.guildhall.eth` to itself, with
/// addr = caller, their skills, score 0, status active and `guild.vouchedBy` = the voucher's label, but only
/// with a VOUCH: an EIP-712 `Vouch(string label,address owner,uint64 expiry)` signed by an existing cert
/// holder of this registrar (registered here or preloaded) whose cert is still theirs in the registry, is
/// active (guild.status == "active") and has guild.score >= MIN_VOUCH_SCORE. Each voucher vouches at most
/// MAX_VOUCHES times. So a fresh wallet can no longer mint itself a clean cert at score 0: it needs a
/// scored member to put their name on it (and to spend one of their few vouches).
///
/// The platform grants this contract ROLE_REGISTRAR on the registry and ROLE_SET_TEXT | ROLE_SET_ADDRESS on
/// the resolver; it only ever writes records of the name it has just minted, so it cannot touch an existing
/// name (including its score). The holder gets no roles, so they cannot repoint the resolver and forge a score.
///
/// One cert name per wallet: `certOf[wallet]` is set on register (or by the deployer's one-time `preload`
/// of certs minted by the previous registrars). A wallet that has one, including one whose cert the platform
/// has revoked, cannot register another. The deployer has no vouch path of its own: it vouches only if it
/// holds a qualifying cert, like anyone else.
contract CertRegistrar {
    bytes32 public constant VOUCH_TYPEHASH = keccak256("Vouch(string label,address owner,uint64 expiry)");
    /// secp256k1n / 2: signatures with a higher s are malleable copies and rejected.
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    IUserRegistry public immutable registry;
    IPermissionedResolver public immutable resolver;
    /// DNS wire format of the parent, e.g. "\x09certified\x09guildhall\x03eth\x00".
    bytes public parentDns;
    /// Who may `preload` (until `isSealed`).
    address public immutable deployer;
    /// A voucher's guild.score must be at least this.
    uint256 public immutable MIN_VOUCH_SCORE;
    /// How many wallets one voucher may vouch for.
    uint256 public immutable MAX_VOUCHES;
    /// EIP712Domain(name "Guildhall CertRegistrar", version "1", chainId, verifyingContract = this).
    bytes32 public immutable DOMAIN_SEPARATOR;

    /// The cert label each wallet holds ("" = none).
    mapping(address => string) public certOf;
    /// Set by `seal()` or by the first `register`; `preload` is closed after that.
    bool public isSealed;
    /// Who vouched for each wallet registered here (zero for preloaded holders).
    mapping(address => address) public voucherOf;
    /// How many vouches each voucher has spent.
    mapping(address => uint256) public vouchesBy;
    /// EIP-712 struct hashes of vouches already used.
    mapping(bytes32 => bool) public vouchUsed;

    event Registered(string label, address indexed owner, string skills);
    event Vouched(string label, address indexed owner, address indexed voucher, string voucherLabel);

    error InvalidLabel(string label);
    error LabelTaken(string label);
    error WalletHasCert(address owner);
    error NotDeployer();
    error AlreadySealed();
    error LengthMismatch();
    error VouchExpired(uint64 expiry);
    error BadVouchSig();
    error VouchUsed();
    error VoucherHasNoCert(address voucher);
    error VoucherNotHolder(address voucher, string label);
    error VoucherInactive(address voucher, string status);
    error VoucherScoreTooLow(address voucher, uint256 score, uint256 minScore);
    error VoucherScoreInvalid(address voucher, string score);
    error VoucherLimitReached(address voucher, uint256 maxVouches);

    constructor(
        IUserRegistry registry_,
        IPermissionedResolver resolver_,
        bytes memory parentDns_,
        uint256 minVouchScore,
        uint256 maxVouches
    ) {
        registry = registry_;
        resolver = resolver_;
        parentDns = parentDns_;
        deployer = msg.sender;
        MIN_VOUCH_SCORE = minVouchScore;
        MAX_VOUCHES = maxVouches;
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Guildhall CertRegistrar"),
                keccak256("1"),
                block.chainid,
                address(this)
            )
        );
    }

    /// One-time import of certs minted by the previous registrars, so their holders count as having one
    /// (and may vouch, if their cert qualifies). Deployer only, before `seal()` and before the first
    /// `register`. Reverts if a wallet already has one.
    function preload(address[] calldata owners, string[] calldata labels) external {
        if (msg.sender != deployer) revert NotDeployer();
        if (isSealed) revert AlreadySealed();
        if (owners.length != labels.length) revert LengthMismatch();
        for (uint256 i; i < owners.length; i++) {
            if (bytes(certOf[owners[i]]).length != 0) revert WalletHasCert(owners[i]);
            if (bytes(labels[i]).length == 0) revert InvalidLabel(labels[i]);
            certOf[owners[i]] = labels[i];
        }
    }

    function seal() external {
        if (msg.sender != deployer) revert NotDeployer();
        isSealed = true;
    }

    /// Mint `label` to the sender with a vouch (`vouchExpiry`, `vouchSig`) signed for (label, sender).
    function register(string calldata label, string calldata skills, uint64 vouchExpiry, bytes calldata vouchSig)
        external
    {
        bytes32 vouchHash = _vouchHash(label, msg.sender, vouchExpiry);
        if (vouchUsed[vouchHash]) revert VouchUsed();
        if (bytes(certOf[msg.sender]).length != 0) revert WalletHasCert(msg.sender);
        if (!validLabel(label)) revert InvalidLabel(label);
        if (registry.findOwner(label) != address(0)) revert LabelTaken(label);

        (address voucher, string memory voucherLabel) = _checkVouch(vouchHash, vouchExpiry, vouchSig);
        vouchUsed[vouchHash] = true;

        isSealed = true;
        certOf[msg.sender] = label;
        voucherOf[msg.sender] = voucher;
        vouchesBy[voucher] += 1;
        registry.register(label, msg.sender, address(0), address(resolver), 0, type(uint64).max);

        bytes memory name = dnsName(label);
        resolver.setAddress(name, 60, abi.encodePacked(msg.sender));
        resolver.setText(name, "guild.skills", skills);
        resolver.setText(name, "guild.score", "0");
        resolver.setText(name, "guild.status", "active");
        resolver.setText(name, "guild.vouchedBy", voucherLabel);
        emit Registered(label, msg.sender, skills);
        emit Vouched(label, msg.sender, voucher, voucherLabel);
    }

    /// The EIP-712 digest a voucher signs for (label, owner, expiry).
    function vouchDigest(string calldata label, address owner, uint64 expiry) public view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, _vouchHash(label, owner, expiry)));
    }

    /// Why `voucher` may not vouch right now (reverts with the same error `register` would), else its label.
    function checkVoucher(address voucher) public view returns (string memory label) {
        label = certOf[voucher];
        if (bytes(label).length == 0) revert VoucherHasNoCert(voucher);
        if (MAX_VOUCHES <= vouchesBy[voucher]) revert VoucherLimitReached(voucher, MAX_VOUCHES);
        if (registry.findOwner(label) != voucher) revert VoucherNotHolder(voucher, label);
        bytes memory name = abi.encodePacked(uint8(bytes(label).length), label, parentDns);
        string memory status = _text(name, "guild.status");
        if (keccak256(bytes(status)) != keccak256("active")) revert VoucherInactive(voucher, status);
        string memory scoreText = _text(name, "guild.score");
        (bool ok, uint256 score) = _parseUint(scoreText);
        if (!ok) revert VoucherScoreInvalid(voucher, scoreText);
        if (score < MIN_VOUCH_SCORE) revert VoucherScoreTooLow(voucher, score, MIN_VOUCH_SCORE);
    }

    function dnsName(string calldata label) public view returns (bytes memory) {
        return SubnameLabels.dnsName(label, parentDns);
    }

    /// Same rule as the web's labelError (SubnameLabels.valid). The live deployment predates the "--" rule.
    function validLabel(string calldata label) public pure returns (bool) {
        return SubnameLabels.valid(label);
    }

    function _vouchHash(string calldata label, address owner, uint64 expiry) private pure returns (bytes32) {
        return keccak256(abi.encode(VOUCH_TYPEHASH, keccak256(bytes(label)), owner, expiry));
    }

    /// Expiry, a 65-byte low-s signature over `structHash`, then the recovered voucher's standing.
    function _checkVouch(bytes32 structHash, uint64 expiry, bytes calldata sig)
        private
        view
        returns (address voucher, string memory voucherLabel)
    {
        if (block.timestamp > expiry) revert VouchExpired(expiry);
        if (sig.length != 65) revert BadVouchSig();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > HALF_N || (v != 27 && v != 28)) revert BadVouchSig();
        voucher = ecrecover(keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash)), v, r, s);
        if (voucher == address(0)) revert BadVouchSig();
        voucherLabel = checkVoucher(voucher);
    }

    /// Text record `key` of `name` via the resolver's ENSIP-10 `resolve`; "" if the read fails or is malformed.
    function _text(bytes memory name, string memory key) private view returns (string memory) {
        bytes memory inner = abi.encodeCall(ITextResolver.text, (DnsNames.namehash(name), key));
        try IExtendedResolver(address(resolver)).resolve(name, inner) returns (bytes memory out) {
            if (out.length < 64) return "";
            return abi.decode(out, (string));
        } catch {
            return "";
        }
    }

    /// Plain decimal ("0", "42"); false for "", any non-digit, or more than 30 digits (fail closed).
    function _parseUint(string memory t) private pure returns (bool ok, uint256 n) {
        bytes memory b = bytes(t);
        if (b.length == 0 || b.length > 30) return (false, 0);
        for (uint256 i; i < b.length; i++) {
            uint8 c = uint8(b[i]);
            if (c < 48 || c > 57) return (false, 0);
            n = n * 10 + (c - 48);
        }
        return (true, n);
    }
}
