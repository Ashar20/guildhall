"use client";
import { useEffect, useState } from "react";
import type { ClientMsg, ServerEvent } from "@guildhall/steer";
import { buildSteer } from "@guildhall/steer";
import { listDevices } from "@guildhall/ens";
import { ChainGuard } from "./ChainGuard";
import { useSigner } from "../lib/signer";
import { randomNonce } from "../lib/post";
import { deviceConfig } from "../lib/config";
import { browserEnsClient } from "../lib/ens-client";
import { credentialFor, newSessionKey, signPass, signSessionSteerWeb } from "../lib/passkey";
import { SEPOLIA_CHAIN_ID } from "../lib/wagmi";
import styles from "./SteerBox.module.css";

const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;

/** A pass lives 4 hours (the server's limit), less a minute for clock skew between this browser and the server. */
const PASS_TTL_S = 4 * 3600 - 60;

type DeviceSession = { key: CryptoKey; device: string; jobId: string; startedAt: number; expiry: bigint };

/** What the room server says to a pass when it runs without device support: wallet steering is the only way then. */
const DEVICES_OFF = "device steering is not enabled on this server";

/** Refusals that mean the server no longer has this session (replaced, expired, wrong job, revoked). */
const SESSION_GONE = /start steering on this device|^device revoked/;

/**
 * An approved steerer's input. A cert name with devices steers only from a device: a passkey signs a pass
 * for this room and job, and a session key (memory only) signs each steer. Otherwise the wallet signs a Steer
 * (room, job, text hash, fresh nonce, short expiry). Either way it sends { type: "steer" };
 * useRoom's send puts bigints on the wire as "<n>n".
 */
export function SteerBox({ room, jobId, certName, send, events = [] }: { room: string; jobId?: string; certName: string; send: (m: ClientMsg) => void; events?: ServerEvent[] }) {
  const { keeper } = deviceConfig();
  // undefined: still reading; []: no devices (or unreadable: the server then says why it refuses a wallet steer)
  const [devices, setDevices] = useState<string[] | undefined>(keeper ? undefined : []);
  const [session, setSession] = useState<DeviceSession | null>(null);
  useEffect(() => {
    if (!keeper) return;
    let on = true;
    setDevices(undefined);
    listDevices(browserEnsClient(), keeper, certName).then((d) => { if (on) setDevices(d); }, () => { if (on) setDevices([]); });
    return () => { on = false; };
  }, [keeper, certName]);

  if (devices === undefined) return <p className={styles.waiting}>Checking {certName}'s devices…</p>;
  // A server without device support refuses every pass: fall back to the wallet box (it accepts wallet steers).
  const serverOff = events.some((e) => e.type === "device.blocked" && e.reason === DEVICES_OFF);
  if (devices.length === 0 || serverOff) return <WalletSteerBox room={room} jobId={jobId} certName={certName} send={send} />;
  return <DeviceSteerBox room={room} jobId={jobId} certName={certName} send={send} events={events} devices={devices} session={session} setSession={setSession} />;
}

function DeviceSteerBox({ room, jobId, certName, send, events, devices, session, setSession }: {
  room: string; jobId?: string; certName: string; send: (m: ClientMsg) => void; events: ServerEvent[]; devices: string[];
  session: DeviceSession | null; setSession: (s: DeviceSession | null) => void;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, setTick] = useState(0);

  // Re-render when the pass runs out, so the box goes back to Start without a reload.
  const expiry = session?.expiry;
  useEffect(() => {
    if (expiry === undefined) return;
    const ms = Number(expiry) * 1000 - Date.now();
    if (ms <= 0) return;
    const t = setTimeout(() => setTick((n) => n + 1), ms + 50);
    return () => clearTimeout(t);
  }, [expiry]);

  if (!jobId) return <p className={styles.waiting}>You're approved. The steer box opens when the job starts.</p>;

  const held = devices.find((d) => credentialFor(d));
  if (!held) return <p className={styles.waiting}>Add this device on the <a href="/devices">Devices page</a> to steer here.</p>;

  const current = session && session.jobId === jobId ? session : null;
  // Only events after the pass was sent count: an earlier device.active belongs to an earlier session.
  const after = current ? events.slice(current.startedAt) : [];
  // A steer.blocked reaches its sender only, so one after the pass is this steerer's.
  const gone = after.some((e) => e.type === "steer.blocked" && SESSION_GONE.test(e.reason));
  const mine = current && !gone && Date.now() / 1000 < Number(current.expiry) ? current : null;
  const active = mine && after.find((e) => e.type === "device.active" && e.by === certName && e.device === mine.device);
  const blocked = mine && !active ? after.findLast((e) => e.type === "device.blocked") : undefined;

  async function start() {
    const id = credentialFor(held!);
    if (!id || !jobId) return;
    setBusy(true);
    setError(null);
    try {
      const { key, publicKey } = await newSessionKey();
      const pass = { certName, room, jobId: BigInt(jobId), device: held!, sessionKey: publicKey, expiry: BigInt(Math.floor(Date.now() / 1000) + PASS_TTL_S) };
      const assertion = await signPass(deviceConfig().rpId, id, pass);
      setSession({ key, device: held!, jobId, startedAt: events.length, expiry: pass.expiry });
      send({ type: "device.pass", pass, assertion });
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (!text.trim() || !jobId || !mine) return;
    setBusy(true);
    setError(null);
    try {
      const body = text.trim();
      const steer = await signSessionSteerWeb(mine.key, { message: buildSteer(room, BigInt(jobId), body, randomNonce()), text: body, signature: "0x", certName }, SEPOLIA_CHAIN_ID);
      send({ type: "steer", steer });
      setText("");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  if (!active) {
    return (
      <div className={`card form ${styles.box}`}>
        <p className="field-hint">Steering as {certName} from {held}. Your passkey signs a pass that lasts 4 hours.</p>
        <div className="button-row">
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void start()}>{busy ? "Waiting for your passkey…" : "Start steering on this device"}</button>
        </div>
        {blocked && blocked.type === "device.blocked" && <p role="alert">{blocked.reason}</p>}
        {error && <p role="alert">{error}</p>}
      </div>
    );
  }
  return (
    <form className={`card form ${styles.box}`} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className="field">
        <label htmlFor="steer-text">Steer</label>
        <textarea id="steer-text" value={text} onChange={(e) => setText(e.target.value)} rows={3} placeholder="Point the agent at a bug: what and where" />
        <p className="field-hint">Signed by {mine!.device} ({active.type === "device.active" && active.synced ? "synced passkey" : "device-bound"}). It counts only if the agent's exploit test passes.</p>
      </div>
      <div className="button-row">
        <button type="submit" disabled={busy || !text.trim()}>{busy ? "Signing…" : "Send steer"}</button>
      </div>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

function WalletSteerBox({ room, jobId, certName, send }: { room: string; jobId?: string; certName: string; send: (m: ClientMsg) => void }) {
  const signer = useSigner();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!jobId) return <p className={styles.waiting}>You're approved. The steer box opens when the job starts.</p>;

  async function submit() {
    if (!text.trim() || !jobId) return;
    setBusy(true);
    setError(null);
    try {
      const steer = await signer.signSteer(room, BigInt(jobId), text.trim(), randomNonce(), certName);
      send({ type: "steer", steer });
      setText("");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={`card form ${styles.box}`} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className="field">
        <label htmlFor="steer-text">Steer</label>
        <textarea id="steer-text" value={text} onChange={(e) => setText(e.target.value)} rows={3} placeholder="Point the agent at a bug: what and where" />
        <p className="field-hint">Signed as {certName}. It counts only if the agent's exploit test passes.</p>
      </div>
      <div className="button-row">
        <ChainGuard>
          <button type="submit" disabled={busy || !text.trim()}>{busy ? "Signing…" : "Send steer"}</button>
        </ChainGuard>
      </div>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
