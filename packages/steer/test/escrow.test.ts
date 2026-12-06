import { test } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, http, keccak256, namehash, recoverTypedDataAddress, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ESCROW_TYPES,
  FEEDBACK_TYPES,
  MAX_FEEDBACK_URI,
  PERMIT_TYPES,
  SEPOLIA_SALT,
  TACHI_SALT,
  buildFeedback,
  escrowDomain,
  hashFeedbackUri,
  recoverAcceptLead,
  recoverFeedback,
  recoverCreateJob,
  recoverCredit,
  recoverCreditAttest,
  recoverRelease,
  recoverSetEvaluator,
  signAcceptLead,
  signCreateJob,
  signCredit,
  signCreditAttest,
  findingIdHash,
  signFeedback,
  signPermit,
  signRelease,
  signSetEvaluator,
  registryDomain,
  tokenDomain,
  type CreateJobReq,
} from "../src/escrow.js";

// Fixed keys and addresses shared with contracts/test/GuildEscrowSig.t.sol (test_tsFixtureRecovers).
const client = privateKeyToAccount(`0x${"01".repeat(32)}`);
const lead = privateKeyToAccount(`0x${"02".repeat(32)}`);
const lead3 = privateKeyToAccount(`0x${"03".repeat(32)}`); // replacement lead
const attestor = privateKeyToAccount(`0x${"04".repeat(32)}`); // the room server's credit-attestor (GuildEscrowRelay.attestor)
const TOKEN: Address = "0x00000000000000000000000000000000000000A5";
const ESCROW: Address = "0x00000000000000000000000000000000000000E4";
const RELAY: Address = "0x00000000000000000000000000000000000000E5"; // verifies the escrow signatures
const REGISTRY: Address = "0x00000000000000000000000000000000000000E6"; // AgentRegistry: verifies feedback signatures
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
const credit = { jobId: 1n, steerer: "0x0000000000000000000000000000000000005678" as Address, points: 3, findingId: findingIdHash("J1-1"), nonce: 2n, expiry: EXPIRY };
// Fixture story: job 1 is created (client + lead accept), lead credits finding J1-1 (attestor co-signs), client replaces lead with
// lead3 (who accepts), lead3 releases.
const setEval = { jobId: 1n, evaluator: lead3.address, nonce: 3n, expiry: EXPIRY };
const accept3 = { roomNode: ROOM, client: client.address, leadBps: 500, nonce: 8n, expiry: EXPIRY };
const release = { jobId: 1n, approve: true, nonce: 4n, expiry: EXPIRY };
// After the release, the client and the job's (replacement) lead each rate agent #1 on the registry.
const rDomain = registryDomain(REGISTRY, TACHI_SALT);
const clientFeedback = buildFeedback({ agentId: 1n, jobId: 1n, score: 90, uri: "guildhall:clean report", nonce: 5n, expiry: EXPIRY });
const leadFeedback = buildFeedback({ agentId: 1n, jobId: 1n, score: -20, uri: "", nonce: 9n, expiry: EXPIRY });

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
  assert.equal(str("Credit"), "Credit(uint256 jobId,address steerer,uint32 points,bytes32 findingId,uint256 nonce,uint64 expiry)");
  assert.equal(str("CreditAttest"), "CreditAttest(uint256 jobId,address steerer,uint32 points,bytes32 findingId,uint256 nonce,uint64 expiry)");
  assert.equal(str("Release"), "Release(uint256 jobId,bool approve,uint256 nonce,uint64 expiry)");
  const f = `Feedback(${FEEDBACK_TYPES.Feedback.map((x) => `${x.type} ${x.name}`).join(",")})`;
  // contracts/src/AgentRegistry.sol FEEDBACK_TYPEHASH
  assert.equal(f, "Feedback(uint256 agentId,uint256 jobId,int8 score,bytes32 uriHash,uint256 nonce,uint64 expiry)");
});

test("registry domain and feedback message", () => {
  assert.deepEqual(rDomain, { name: "AgentRegistry", version: "1", chainId: 11155111, verifyingContract: REGISTRY, salt: TACHI_SALT });
  assert.equal(clientFeedback.uriHash, hashFeedbackUri("guildhall:clean report"));
  // keccak256("") (cast keccak "")
  assert.equal(hashFeedbackUri(""), "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.deepEqual(leadFeedback, { agentId: 1n, jobId: 1n, score: -20, uriHash: hashFeedbackUri(""), nonce: 9n, expiry: EXPIRY });
  for (const score of [101, -101, 1.5, Number.NaN]) {
    assert.throws(() => buildFeedback({ agentId: 1n, jobId: 1n, score, uri: "", nonce: 1n, expiry: EXPIRY }), /score/);
  }
  assert.throws(() => buildFeedback({ agentId: 1n, jobId: 1n, score: 1, uri: "x".repeat(MAX_FEEDBACK_URI + 1), nonce: 1n, expiry: EXPIRY }), /uri/);
});

test("feedback signs and recovers the party; another domain recovers someone else", async () => {
  const sig = await signFeedback(client, rDomain, clientFeedback);
  assert.equal(await recoverFeedback(rDomain, clientFeedback, sig), client.address);
  // a signature over the escrow relay's domain is not a registry signature
  assert.notEqual(await recoverFeedback(registryDomain(RELAY, TACHI_SALT), clientFeedback, sig), client.address);
  assert.notEqual(await recoverFeedback(rDomain, { ...clientFeedback, score: 100 }, sig), client.address);
});

test("each type signs and recovers the signer", async () => {
  assert.equal(await recoverCreateJob(domain, job, await signCreateJob(client, domain, job)), client.address);
  assert.equal(await recoverAcceptLead(domain, accept, await signAcceptLead(lead, domain, accept)), lead.address);
  assert.equal(await recoverSetEvaluator(domain, setEval, await signSetEvaluator(client, domain, setEval)), client.address);
  assert.equal(await recoverCredit(domain, credit, await signCredit(lead, domain, credit)), lead.address);
  assert.equal(await recoverCreditAttest(domain, credit, await signCreditAttest(attestor, domain, credit)), attestor.address);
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

test("findingIdHash is keccak256 of the id string; Credit and CreditAttest are different messages", async () => {
  // cast keccak "J1-1"
  assert.equal(findingIdHash("J1-1"), keccak256(toHex("J1-1")));
  assert.notEqual(findingIdHash("J1-1"), findingIdHash("J1-2"));
  // the lead's Credit signature is not an attestation (and vice versa): own typehash
  const leadSig = await signCredit(lead, domain, credit);
  assert.notEqual(await recoverCreditAttest(domain, credit, leadSig), lead.address);
  const att = await signCreditAttest(attestor, domain, credit);
  assert.notEqual(await recoverCredit(domain, credit, att), attestor.address);
  // the finding id is signed
  assert.notEqual(await recoverCredit(domain, { ...credit, findingId: findingIdHash("J1-2") }, leadSig), lead.address);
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
  credit: "0x3ffdf789a40f897fbb4e78e851ad344dae18486307a171be93b2134ad4c1f6f35d4ab8516c132d019cc8d9303ae191f8efc874bb5b146cb1e4e68f71392275191c",
  creditAttest: "0x0d43ce70cb3f9c4ee24828bad833e0f8337a0333354bd275ae510fe9ce43c5aa58a184d3e25af674891cbf34d3130eb7c98e2ac479cadd859b1c7f2170dc08111c",
  setEvaluator: "0x8fbd408b8057da38c3df3ca54efebef8f4c3af49ab87adc67f5412bd3247fc3e26d7fb9140d01523cf246473a83ce6162e994bfc84b22e90d75edf7a601895ad1b",
  acceptLead3: "0xe609c80dfd4e0e92ac3eff824454860812ce63327d7bbe02f1c73eab72a1edf7176c79ccb5840c7e46ef0e8b2f690b0acea02a4e0f9d39fd6d7167ca5a8bd6811c",
  release: "0x6e3fedc2ae0735b82b40b48df937de64230a3caf9d5072318014aec87fee13234da7e1310c2d040ffe691699521d4792ccfc1812a316e6716a7ec8ee7200259d1b",
  clientFeedback: "0xd7bdce4bb8426ab17cca731e126daf0c109d56574a2a9a36539436f9f11cfe123c349ccf863b86340b9cdf11a6cd1c16eaa127b4af072f5018e8d62406bf81cb1c",
  leadFeedback: "0x8b288deaecbe0980daefd8490a4137e6d073ca9d58db1d7284499c147d7a198d01a809af5a775ad7fa62b8d8f6995ffec252b180624cb2fe4c1055df795e7a901c",
  permit: { v: 28, r: "0x8600900852e661c8d12e088975cebf3c3d35990dba3cc3d4114429cbacbfa1a3", s: "0x04277b1e56610755ff83beb701c5ed8cc0a5ff7da35469aeb56d9a97e0ea8470" },
};

test("fixtures for the Solidity cross-check", async () => {
  const createJob = await signCreateJob(client, domain, job);
  const acceptLead = await signAcceptLead(lead, domain, accept);
  const creditSig = await signCredit(lead, domain, credit);
  const creditAttestSig = await signCreditAttest(attestor, domain, credit);
  const setEvaluator = await signSetEvaluator(client, domain, setEval);
  const acceptLead3 = await signAcceptLead(lead3, domain, accept3);
  const releaseSig = await signRelease(lead3, domain, release);
  const clientFeedbackSig = await signFeedback(client, rDomain, clientFeedback);
  const leadFeedbackSig = await signFeedback(lead3, rDomain, leadFeedback);
  const permit = await signPermit(client, tokenDomain(TOKEN, TACHI_SALT), {
    owner: client.address,
    spender: ESCROW,
    value: 20_000_000n,
    nonce: 0n,
    deadline: EXPIRY,
  });
  console.log(JSON.stringify({ client: client.address, lead: lead.address, lead3: lead3.address, attestor: attestor.address, ROOM, TACHI_SALT, findingId: credit.findingId, createJob, acceptLead, credit: creditSig, creditAttest: creditAttestSig, setEvaluator, acceptLead3, release: releaseSig, clientFeedback: clientFeedbackSig, leadFeedback: leadFeedbackSig, permit: { v: permit.v, r: permit.r, s: permit.s } }, null, 2));
  assert.equal(createJob, FIXTURE.createJob);
  assert.equal(acceptLead, FIXTURE.acceptLead);
  assert.equal(creditSig, FIXTURE.credit);
  assert.equal(creditAttestSig, FIXTURE.creditAttest);
  assert.equal(setEvaluator, FIXTURE.setEvaluator);
  assert.equal(acceptLead3, FIXTURE.acceptLead3);
  assert.equal(releaseSig, FIXTURE.release);
  assert.equal(clientFeedbackSig, FIXTURE.clientFeedback);
  assert.equal(leadFeedbackSig, FIXTURE.leadFeedback);
  assert.deepEqual({ v: permit.v, r: permit.r, s: permit.s }, FIXTURE.permit);
});
