import { describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { TACHI_SALT, hashFeedbackUri, recoverFeedback, registryDomain, type ServerEvent } from "@guildhall/steer";
import { agentFor, feedbackMsg, finishedJob, rateable, scoreForStars, starsForScore } from "../lib/room-actions";
import { agentLabel } from "../lib/post";
import { liveRoom, type RoomSnapshot } from "../lib/room-client";
import { walletSigner } from "../lib/wallet-signer";
import { createWalletClient, http, type Address } from "viem";
import { sepolia } from "viem/chains";

const client = privateKeyToAccount(`0x${"0c".repeat(32)}`);
const lead = privateKeyToAccount(`0x${"0b".repeat(32)}`);
const OWNER: Address = "0x00000000000000000000000000000000000000aa";
const REGISTRY: Address = "0x00000000000000000000000000000000000000a2";
const ev = (e: Record<string, unknown>) => ({ at: 1, ...e }) as unknown as ServerEvent;

const closed = (over: Partial<RoomSnapshot> = {}): RoomSnapshot => ({
  name: "r.rooms.guildhall.eth", paused: false, client: client.address, evaluator: lead.address, agentOwner: OWNER,
  history: [ev({ type: "job.started", jobId: "7", target: "t" }), ev({ type: "job.approved", jobId: "7", tx: "0x01" })],
  applications: [], presence: [], finished: { jobId: "7", lead: lead.address, outcome: "approved" }, ...over,
});

describe("feedback helpers", () => {
  it("maps 1–5 stars onto the registry's -100..100 and back", () => {
    expect([1, 2, 3, 4, 5].map(scoreForStars)).toEqual([-100, -50, 0, 50, 100]);
    expect([-100, -50, 0, 50, 100, 30, -80].map(starsForScore)).toEqual([1, 2, 3, 4, 5, 4, 1]);
    expect(() => scoreForStars(6)).toThrow();
  });

  it("feedbackMsg: the note is the uri (trimmed), hashed into the message, with a fresh nonce and a short expiry", () => {
    const a = feedbackMsg(1n, "7", 50, "  clean report  ");
    const b = feedbackMsg(1n, "7", 50, "");
    expect(a.uri).toBe("clean report");
    expect(a.feedback).toMatchObject({ agentId: 1n, jobId: 7n, score: 50, uriHash: hashFeedbackUri("clean report") });
    expect(b.feedback.uriHash).toBe(hashFeedbackUri(""));
    expect(a.feedback.nonce).not.toBe(b.feedback.nonce);
    const now = BigInt(Math.floor(Date.now() / 1000));
    expect(a.feedback.expiry > now && a.feedback.expiry <= now + 600n).toBe(true);
  });

  it("walletSigner.signFeedback signs over the AgentRegistry's domain (NEXT_PUBLIC_AGENT_REGISTRY)", async () => {
    // config needs every variable; only the registry matters for this domain
    process.env.NEXT_PUBLIC_ROOM_SERVER = "http://srv.test";
    for (const k of ["ESCROW_RELAY", "USD", "ESCROW", "CERT_REGISTRAR", "ROOM_REGISTRAR"]) process.env[`NEXT_PUBLIC_${k}`] = "0x00000000000000000000000000000000000000e1";
    process.env.NEXT_PUBLIC_CERT_PARENT = "c.eth";
    process.env.NEXT_PUBLIC_ROOMS_PARENT = "r.eth";
    process.env.NEXT_PUBLIC_AGENT_REGISTRY = REGISTRY;
    const w = createWalletClient({ account: client, chain: sepolia, transport: http("http://127.0.0.1:1") });
    const { feedback } = feedbackMsg(1n, "7", -50, "late");
    const sig = await walletSigner(w).signFeedback(feedback);
    expect(await recoverFeedback(registryDomain(REGISTRY, TACHI_SALT), feedback, sig)).toBe(client.address);
  });

  it("finishedJob: the server's record, or for older rooms the last approve/reject in the feed and the current lead", () => {
    expect(finishedJob(closed(), [])).toEqual({ jobId: "7", lead: lead.address, outcome: "approved" });
    const old = closed({ finished: undefined });
    expect(finishedJob(old, old.history)).toEqual({ jobId: "7", lead: lead.address, outcome: "approved", agentOwner: OWNER });
    expect(finishedJob(old, [...old.history, ev({ type: "job.refunded", jobId: "8", tx: "0x02" })])).toBeNull();
    expect(finishedJob(closed({ finished: undefined, history: [] }), [])).toBeNull();
  });

  it("rateable: only the finished job's client or lead, until they have rated", () => {
    const s = closed();
    expect(rateable(s, s.history, client.address)).toEqual({ jobId: "7", agentOwner: OWNER });
    expect(rateable(s, s.history, lead.address)).toEqual({ jobId: "7", agentOwner: OWNER });
    expect(rateable(s, s.history, OWNER)).toBeNull();
    expect(rateable(s, s.history, undefined)).toBeNull();
    const rated = closed({ feedback: [{ agentId: "1", jobId: "7", from: client.address, score: 50, uri: "", tx: "0x03", at: 2 }] });
    expect(rateable(rated, rated.history, client.address)).toBeNull();
    expect(rateable(rated, rated.history, lead.address)).toEqual({ jobId: "7", agentOwner: OWNER });
    // a job still running (a new one after the rated job) is not rateable
    expect(rateable(closed({ jobId: "8" }), s.history, client.address)).toBeNull();
  });

  it("liveRoom: job.approved records the finished job and its lead; agent.feedback is added", () => {
    const s: RoomSnapshot = { ...closed({ finished: undefined, history: [] }), jobId: "7" };
    const live = liveRoom(s, [
      ev({ type: "job.rejected", jobId: "7", tx: "0x01" }),
      ev({ type: "agent.feedback", agentId: "1", jobId: "7", from: lead.address, score: -50, uri: "", tx: "0x04" }),
    ]);
    expect(live.jobId).toBeUndefined();
    expect(live.finished).toEqual({ jobId: "7", lead: lead.address, outcome: "rejected", agentOwner: OWNER });
    expect(live.feedback).toEqual([{ agentId: "1", jobId: "7", from: lead.address, score: -50, uri: "", tx: "0x04", at: 1 }]);
    expect(rateable(live, [], lead.address)).toBeNull();
  });

  it("rateable keeps the finished job's agent owner when a new draft names another agent", () => {
    const other = "0x00000000000000000000000000000000000000cc" as Address;
    const s = closed({ finished: { jobId: "7", lead: lead.address, outcome: "approved", agentOwner: OWNER }, agentOwner: other });
    expect(rateable(s, s.history, client.address)).toEqual({ jobId: "7", agentOwner: OWNER });
    // jobs finished before agentOwner was recorded: the room's agent owner (old behaviour)
    const old = closed({ finished: { jobId: "7", lead: lead.address, outcome: "approved" }, agentOwner: other });
    expect(rateable(old, old.history, client.address)).toEqual({ jobId: "7", agentOwner: other });
  });

  it("agentFor: the registry entry owned by the job's agent owner", () => {
    const agents = [
      { agentId: 1n, owner: "0x00000000000000000000000000000000000000bb" as Address, ensName: "x", capability: "c", endpoint: "" },
      { agentId: 2n, owner: OWNER, ensName: "y", capability: "c", endpoint: "" },
    ];
    expect(agentFor(agents, OWNER.toUpperCase().replace("0X", "0x"))?.agentId).toBe(2n);
    expect(agentFor(agents, undefined)).toBeUndefined();
  });

  it("agentLabel: the post form's option shows the average score and rating count when the server has them", () => {
    const a = { agentId: 1n, owner: OWNER, ensName: "audit.agents.guildhall.eth", capability: "security-review", endpoint: "" };
    expect(agentLabel(a)).toBe("audit.agents.guildhall.eth");
    expect(agentLabel({ ...a, jobs: 0, scoreSum: 0 })).toBe("audit.agents.guildhall.eth · no ratings yet");
    expect(agentLabel({ ...a, jobs: 2, scoreSum: 90 })).toBe("audit.agents.guildhall.eth · avg +45 · 2 ratings");
    expect(agentLabel({ ...a, jobs: 1, scoreSum: -100 })).toBe("audit.agents.guildhall.eth · avg −100 · 1 rating");
  });
});
