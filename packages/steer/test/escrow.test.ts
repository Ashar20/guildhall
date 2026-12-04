import { test } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, http, namehash, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ESCROW_TYPES,
  PERMIT_TYPES,
  SEPOLIA_SALT,
  TACHI_SALT,
  escrowDomain,
  recoverAcceptLead,
  recoverCreateJob,
  recoverCredit,
  recoverRelease,
  recoverSetEvaluator,
  signAcceptLead,
  signCreateJob,
  signCredit,
  signPermit,
  signRelease,
  signSetEvaluator,
  tokenDomain,
  type CreateJobReq,
} from "../src/escrow.js";

// Fixed keys and addresses shared with contracts/test/GuildEscrowSig.t.sol (test_tsFixtureRecovers).
const client = privateKeyToAccount(`0x${"01".repeat(32)}`);
const lead = privateKeyToAccount(`0x${"02".repeat(32)}`);
const lead3 = privateKeyToAccount(`0x${"03".repeat(32)}`); // replacement lead
const TOKEN: Address = "0x00000000000000000000000000000000000000A5";
const ESCROW: Address = "0x00000000000000000000000000000000000000E4";
const RELAY: Address = "0x00000000000000000000000000000000000000E5"; // verifies the escrow signatures
const EXPIRY = 2_000_000_000n;
const ROOM: Hex = namehash("demo.guildhall.eth");

const domain = escrowDomain(RELAY, TACHI_SALT);

const job: CreateJobReq = {
  agentOwner: "0x0000000000000000000000000000000000001234",
  evaluator: lead.address,
  amount: 20_000_000n,
  deadline: EXPIRY,
  roomNode: ROOM,
  leadBps: 500,
  nonce: 1n,
  expiry: EXPIRY,
};
const accept = { roomNode: ROOM, client: client.address, leadBps: 500, nonce: 7n, expiry: EXPIRY };
const credit = { jobId: 1n, steerer: "0x0000000000000000000000000000000000005678" as Address, points: 3, nonce: 2n, expiry: EXPIRY };
// Fixture story: job 1 is created (client + lead accept), lead credits, client replaces lead with
// lead3 (who accepts), lead3 releases.
const setEval = { jobId: 1n, evaluator: lead3.address, nonce: 3n, expiry: EXPIRY };
const accept3 = { roomNode: ROOM, client: client.address, leadBps: 500, nonce: 8n, expiry: EXPIRY };
const release = { jobId: 1n, approve: true, nonce: 4n, expiry: EXPIRY };

test("salts and domain", () => {
  // Same values as Solidity keccak256("tachi-signet") / keccak256("sepolia") (checked with `cast keccak`).
  assert.equal(TACHI_SALT, "0xa7367e807999cecdd25f16bf318589205a6da14d3450b8158448c6929f1bc93b");
  assert.equal(SEPOLIA_SALT, "0xe1f58df0b51f34f4835aba989f0aa2f2e66218cab53207bafd3dbf37270bd39a");
  assert.deepEqual(domain, { name: "Guildhall Escrow", version: "1", chainId: 11155111, verifyingContract: RELAY, salt: TACHI_SALT });
  assert.equal(escrowDomain(RELAY, SEPOLIA_SALT, 1).chainId, 1);
});

test("type strings match the Solidity typehashes", () => {
  const str = (t: keyof typeof ESCROW_TYPES) =>
    `${t}(${ESCROW_TYPES[t].map((f) => `${f.type} ${f.name}`).join(",")})`;
  assert.equal(str("CreateJob"), "CreateJob(address agentOwner,address evaluator,uint96 amount,uint64 deadline,bytes32 roomNode,uint16 leadBps,uint256 nonce,uint64 expiry)");
  assert.equal(str("AcceptLead"), "AcceptLead(bytes32 roomNode,address client,uint16 leadBps,uint256 nonce,uint64 expiry)");
  assert.equal(str("SetEvaluator"), "SetEvaluator(uint256 jobId,address evaluator,uint256 nonce,uint64 expiry)");
  assert.equal(str("Credit"), "Credit(uint256 jobId,address steerer,uint32 points,uint256 nonce,uint64 expiry)");
  assert.equal(str("Release"), "Release(uint256 jobId,bool approve,uint256 nonce,uint64 expiry)");
});

test("each type signs and recovers the signer", async () => {
  assert.equal(await recoverCreateJob(domain, job, await signCreateJob(client, domain, job)), client.address);
  assert.equal(await recoverAcceptLead(domain, accept, await signAcceptLead(lead, domain, accept)), lead.address);
  assert.equal(await recoverSetEvaluator(domain, setEval, await signSetEvaluator(client, domain, setEval)), client.address);
  assert.equal(await recoverCredit(domain, credit, await signCredit(lead, domain, credit)), lead.address);
  assert.equal(await recoverRelease(domain, release, await signRelease(lead3, domain, release)), lead3.address);
});

test("a WalletClient signs the same bytes as its account", async () => {
  const wallet = createWalletClient({ account: lead, transport: http("http://127.0.0.1:1") }); // local account: no RPC
  assert.equal(await signCredit(wallet, domain, credit), await signCredit(lead, domain, credit));
});

test("a signature over another salt recovers someone else", async () => {
  const sig = await signCredit(lead, escrowDomain(RELAY, SEPOLIA_SALT), credit);
  assert.notEqual(await recoverCredit(domain, credit, sig), lead.address);
});

test("permit signature recovers the owner", async () => {
  const tDomain = tokenDomain(TOKEN, TACHI_SALT);
  assert.deepEqual(tDomain, { name: "Guildhall Test USD", version: "1", chainId: 11155111, verifyingContract: TOKEN, salt: TACHI_SALT });
  const msg = { owner: client.address, spender: ESCROW, value: 20_000_000n, nonce: 0n, deadline: EXPIRY };
  const p = await signPermit(client, tDomain, msg);
  const signer = await recoverTypedDataAddress({
    domain: tDomain,
    types: PERMIT_TYPES,
    primaryType: "Permit",
    message: msg,
    signature: { r: p.r, s: p.s, v: BigInt(p.v) },
  });
  assert.equal(signer, client.address);
  assert.equal(p.value, msg.value);
  assert.equal(p.deadline, msg.deadline);
});

// Fixed inputs → fixed signatures (RFC 6979). These exact bytes are pasted into
// contracts/test/GuildEscrowSig.t.sol so the contract is checked against viem, not against itself.
const FIXTURE = {
  createJob: "0xcc9cb3739b31228d55c70586ad61c59009e445e1162fc0ffe700568387e902a47d9c5c573cb2ae7f03a8f1f57ed7c6462c53a87512bb26083fb7b927614d9b531c",
  acceptLead: "0x0530f4978859a5ff4da1df57abd5cba98b53c11f17893da52572660621f355604324c0a5e193c25ffcc5ccfad93cfc075fee9ca0d9ce2aa630c0d3571eb6e3551b",
  credit: "0xd4c162533b315bf1c0e9b8f7b9fe4908a336fd7594407fe28aeb468369d2746f59f333bed06d60001cb318db44670837c9d605d8706e3c8d0cdde9bb6304c5681c",
  setEvaluator: "0x8fbd408b8057da38c3df3ca54efebef8f4c3af49ab87adc67f5412bd3247fc3e26d7fb9140d01523cf246473a83ce6162e994bfc84b22e90d75edf7a601895ad1b",
  acceptLead3: "0xe609c80dfd4e0e92ac3eff824454860812ce63327d7bbe02f1c73eab72a1edf7176c79ccb5840c7e46ef0e8b2f690b0acea02a4e0f9d39fd6d7167ca5a8bd6811c",
  release: "0x6e3fedc2ae0735b82b40b48df937de64230a3caf9d5072318014aec87fee13234da7e1310c2d040ffe691699521d4792ccfc1812a316e6716a7ec8ee7200259d1b",
  permit: { v: 28, r: "0x8600900852e661c8d12e088975cebf3c3d35990dba3cc3d4114429cbacbfa1a3", s: "0x04277b1e56610755ff83beb701c5ed8cc0a5ff7da35469aeb56d9a97e0ea8470" },
};

test("fixtures for the Solidity cross-check", async () => {
  const createJob = await signCreateJob(client, domain, job);
  const acceptLead = await signAcceptLead(lead, domain, accept);
  const creditSig = await signCredit(lead, domain, credit);
  const setEvaluator = await signSetEvaluator(client, domain, setEval);
  const acceptLead3 = await signAcceptLead(lead3, domain, accept3);
  const releaseSig = await signRelease(lead3, domain, release);
  const permit = await signPermit(client, tokenDomain(TOKEN, TACHI_SALT), {
    owner: client.address,
    spender: ESCROW,
    value: 20_000_000n,
    nonce: 0n,
    deadline: EXPIRY,
  });
  console.log(JSON.stringify({ client: client.address, lead: lead.address, lead3: lead3.address, ROOM, TACHI_SALT, createJob, acceptLead, credit: creditSig, setEvaluator, acceptLead3, release: releaseSig, permit: { v: permit.v, r: permit.r, s: permit.s } }, null, 2));
  assert.equal(createJob, FIXTURE.createJob);
  assert.equal(acceptLead, FIXTURE.acceptLead);
  assert.equal(creditSig, FIXTURE.credit);
  assert.equal(setEvaluator, FIXTURE.setEvaluator);
  assert.equal(acceptLead3, FIXTURE.acceptLead3);
  assert.equal(releaseSig, FIXTURE.release);
  assert.deepEqual({ v: permit.v, r: permit.r, s: permit.s }, FIXTURE.permit);
});
