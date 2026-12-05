"use client";
import { useCallback, useEffect, useState } from "react";
import { useAccount, useWalletClient } from "wagmi";
import { addDeviceCalldata, deviceLabelError, listDevices, readDevice, removeDeviceCalldata, splitDeviceName } from "@guildhall/ens";
import { ChainGuard } from "../../components/ChainGuard";
import { WalletBar } from "../../components/WalletBar";
import { browserEnsClient } from "../../lib/ens-client";
import { deviceConfig } from "../../lib/config";
import { createDevicePasskey, credentialFor, forgetCredential } from "../../lib/passkey";
import { fetchCertName } from "../../lib/post";
import { WrongChain } from "../../lib/signer";
import { SEPOLIA_CHAIN_ID } from "../../lib/wagmi";
import styles from "./page.module.css";

const errText = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;

/** DeviceKeeper.MAX_DEVICES: a cert name holds at most this many devices. */
const MAX_DEVICES = 8;

/** The transaction was sent but its outcome could not be read. */
class Unknown extends Error {}

type Row = { name: string; synced: boolean | null };

export default function DevicesPage() {
  const { keeper, rpId } = deviceConfig();
  const { address, chainId } = useAccount();
  const { data: wallet } = useWalletClient();
  const [certName, setCertName] = useState<string | null | undefined>(undefined);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [listFailed, setListFailed] = useState(false);

  useEffect(() => {
    if (!address) { setCertName(null); return; }
    let on = true;
    setCertName(undefined);
    fetchCertName(address).then((c) => { if (on) setCertName(c); }, (e: Error) => { if (on) { setCertName(null); setError(`Could not look up your cert name: ${e.message}`); } });
    return () => { on = false; };
  }, [address]);

  useEffect(() => {
    if (!keeper || !certName) { setRows(null); return; }
    let on = true;
    setListFailed(false);
    (async () => {
      const c = browserEnsClient();
      const names = await listDevices(c, keeper, certName);
      const recs = await Promise.all(names.map((n) => readDevice(c, keeper, n, certName).then((r) => (r.exists ? r.synced : null), () => null)));
      if (on) setRows(names.map((name, i) => ({ name, synced: recs[i]! })));
    })().catch((e: Error) => { if (on) { setListFailed(true); setError(`Could not load your devices: ${e.message}`); } });
    return () => { on = false; };
  }, [keeper, certName, tick]);

  const invalid = label ? deviceLabelError(label) : null;
  const listReady = rows !== null && !listFailed;
  const full = (rows?.length ?? 0) >= MAX_DEVICES;
  const taken = !!certName && rows?.some((r) => r.name === `${label}.${certName}`);

  /**
   * Sends a transaction and waits for its receipt. Throws a plain Error when nothing reached the chain (rejected,
   * or reverted); throws `Unknown` when it was sent but its outcome could not be read (callers keep state and re-read).
   */
  async function send(to: `0x${string}`, data: `0x${string}`) {
    if (chainId !== SEPOLIA_CHAIN_ID) throw new WrongChain(chainId);
    if (!wallet?.account) throw new Error("Wallet not connected");
    const hash = await wallet.sendTransaction({ account: wallet.account, chain: wallet.chain, to, data });
    let receipt;
    try {
      receipt = await browserEnsClient().waitForTransactionReceipt({ hash });
    } catch (e) {
      throw new Unknown(`Could not confirm the transaction (${hash}): ${errText(e)}. Check its status, then reload the list.`);
    }
    if (receipt.status !== "success") throw new Error(`Transaction reverted (${hash})`);
  }

  async function add() {
    if (!keeper || !certName || !label || invalid || taken || !listReady || full) return;
    setBusy("add");
    setError(null);
    const device = `${label}.${certName}`;
    try {
      const { publicKey, synced } = await createDevicePasskey(rpId, certName, label);
      try {
        const call = addDeviceCalldata(keeper, certName.split(".")[0]!, label, publicKey, rpId, synced);
        await send(call.to, call.data);
      } catch (e) {
        if (!(e instanceof Unknown)) forgetCredential(device); // rejected or reverted: not registered
        else setTick((n) => n + 1); // outcome unknown: keep the passkey and re-read the list
        throw e;
      }
      setLabel("");
      setTick((n) => n + 1);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  async function remove(device: string) {
    if (!keeper || !certName) return;
    const deviceLabel = splitDeviceName(device, certName);
    if (!deviceLabel) return;
    setBusy(device);
    setError(null);
    try {
      const call = removeDeviceCalldata(keeper, certName.split(".")[0]!, deviceLabel);
      await send(call.to, call.data);
      forgetCredential(device);
      setTick((n) => n + 1);
    } catch (e) {
      if (e instanceof Unknown) setTick((n) => n + 1);
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <main>
      <header className="page-head">
        <h1>Devices</h1>
        <p>Register a passkey on this device as an ENS name under your cert name. A registered device can steer rooms for you without your wallet signing each steer. Remove it here to cut it off.</p>
      </header>
      <div className={styles.wallet}><WalletBar /></div>
      {!keeper && <p className={styles.note}>Devices aren't configured on this deployment.</p>}
      {keeper && !address && <p className={styles.note}>Connect the wallet that holds your cert name.</p>}
      {keeper && address && certName === undefined && <p role="status">Looking up your cert name…</p>}
      {keeper && address && certName === null && <p className={styles.note}>This wallet holds no cert name. <a href="/register">Get certified</a> first.</p>}
      {keeper && certName && (
        <section className={`card ${styles.panel}`} aria-labelledby="devices-title">
          <h2 id="devices-title" className={styles.title}>{certName}</h2>
          {rows === null ? <p role="status">Loading devices…</p> : rows.length === 0 ? (
            <p className={styles.none}>No devices yet</p>
          ) : (
            <ul className={styles.list} aria-label="Devices">
              {rows.map((r) => (
                <li key={r.name} className={styles.device}>
                  <p className={styles.name}>{r.name}</p>
                  <p className={styles.kind}>
                    <span>{r.synced === null ? "status unavailable" : r.synced ? "synced passkey" : "device-bound"}</span>
                    {credentialFor(r.name) && <span className={styles.here}>this browser</span>}
                    <ChainGuard>
                      <button type="button" className="btn-danger" disabled={busy !== null} onClick={() => void remove(r.name)}>{busy === r.name ? "Removing…" : "Remove"}</button>
                    </ChainGuard>
                  </p>
                </li>
              ))}
            </ul>
          )}
          <form className={`form ${styles.add}`} onSubmit={(e) => { e.preventDefault(); void add(); }}>
            <div className="field">
              <label htmlFor="device-label">Device name</label>
              <input id="device-label" value={label} onChange={(e) => setLabel(e.target.value.toLowerCase())} placeholder="laptop" autoComplete="off" />
              <p className="field-hint">{label && !invalid ? `${label}.${certName}` : "3 to 32 characters: a-z, 0-9 and -"}</p>
              {invalid && <p className="field-error" role="alert">{invalid}</p>}
              {taken && <p className="field-error" role="alert">That device name is already registered</p>}
            </div>
            {full && <p className="field-hint">This cert name has {MAX_DEVICES} devices, the most it can hold. Remove one to add another.</p>}
            <div className="button-row">
              <ChainGuard>
                <button type="submit" disabled={busy !== null || !label || !!invalid || !!taken || !listReady || full}>{busy === "add" ? "Adding…" : "Add this device"}</button>
              </ChainGuard>
            </div>
          </form>
        </section>
      )}
      {error && <p role="alert">{error}</p>}
    </main>
  );
}
