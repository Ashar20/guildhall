"use client";
import { useEffect, useState } from "react";
import { useAccount, useWalletClient } from "wagmi";
import { primaryProfile } from "@guildhall/ens";
import { ChainGuard } from "../../components/ChainGuard";
import { Identity } from "../../components/Identity";
import { browserEnsClient } from "../../lib/ens-client";
import { WrongChain } from "../../lib/signer";
import { SEPOLIA_CHAIN_ID } from "../../lib/wagmi";
import { config } from "../../lib/config";
import styles from "./page.module.css";
import {
  SKILLS,
  certNameOf,
  certOfWallet,
  checkAvailable,
  decodeVouch,
  labelError,
  postCert,
  registerErrorMessage,
  registerTxs,
  voucherStanding,
  vouchProblem,
  walletHasCertMessage,
  type Vouch,
} from "../../lib/register";

type Availability = "checking" | "available" | "taken" | "error";

/** Read at render, so a build without env (config throws) still prerenders; registering then reports the missing variable. */
function certParent(): string {
  try {
    return config.certParent;
  } catch {
    return "(NEXT_PUBLIC_CERT_PARENT not set)";
  }
}

export default function RegisterPage() {
  const { address, chainId } = useAccount();
  const { data: wallet } = useWalletClient();
  const [label, setLabel] = useState("");
  const [touched, setTouched] = useState(false);
  const [skills, setSkills] = useState<string[]>([]);
  const [availability, setAvailability] = useState<Availability>("checking");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // undefined = still reading certOf(wallet); null = none; string = the label it already holds
  const [held, setHeld] = useState<string | null | undefined>(undefined);
  const [done, setDone] = useState<{ certName: string; warning?: string } | null>(null);
  const [vouch, setVouch] = useState<Vouch | null>(null);
  const [vouchError, setVouchError] = useState<string | null>(null);
  const [paste, setPaste] = useState("");
  // undefined = checking; else the voucher's cert label, or why they can't vouch
  const [voucher, setVoucher] = useState<{ ok: true; label: string } | { ok: false; error: string } | undefined>(undefined);

  async function loadVouch(input: string) {
    setVouchError(null);
    try {
      const v = await decodeVouch(input);
      setVouch(v);
      setLabel(v.label);
      setTouched(true);
    } catch (e) {
      setVouch(null);
      setVouchError((e as Error).message);
    }
  }

  // A vouch link opens this page as /register?vouch=<code>.
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get("vouch");
    if (code) void loadVouch(code);
  }, []);

  useEffect(() => {
    if (!vouch) return;
    let live = true;
    setVoucher(undefined);
    voucherStanding(browserEnsClient(), vouch.voucher).then((r) => { if (live) setVoucher(r); });
    return () => { live = false; };
  }, [vouch]);

  useEffect(() => {
    if (!address) return;
    let live = true;
    setHeld(undefined);
    certOfWallet(browserEnsClient(), address)
      .then((l) => { if (live) setHeld(l); })
      .catch(() => { if (live) setHeld(null); }); // the contract still reverts WalletHasCert if this read failed
    return () => { live = false; };
  }, [address]);

  // Prefill the label from the primary name's first label, unless the user already typed one.
  useEffect(() => {
    if (!address || touched) return;
    let live = true;
    primaryProfile(browserEnsClient(), address)
      .then((p) => { if (live && p.name) setLabel(p.name.split(".")[0]!); })
      .catch(() => {});
    return () => { live = false; };
  }, [address, touched]);

  const invalid = label ? labelError(label) : null;

  useEffect(() => {
    if (!label || invalid) return;
    let live = true;
    setAvailability("checking");
    const t = setTimeout(() => {
      checkAvailable(browserEnsClient(), label)
        .then((free) => { if (live) setAvailability(free ? "available" : "taken"); })
        .catch(() => { if (live) setAvailability("error"); });
    }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [label, invalid]);

  const certName = label && !invalid ? certNameOf(label) : null;
  const problem = vouch && address ? vouchProblem(vouch, address) : null;
  const canRegister =
    held === null && !!certName && availability === "available" && skills.length > 0 && !busy && !!vouch && !problem && !!voucher?.ok;

  async function register() {
    if (!canRegister || !address || !vouch) return;
    setError(null);
    setBusy(true);
    try {
      if (chainId !== SEPOLIA_CHAIN_ID) throw new WrongChain(chainId);
      if (!wallet?.account) throw new Error("Wallet not connected");
      for (const tx of registerTxs(label, address, skills, vouch)) {
        const hash = await wallet.sendTransaction({ account: wallet.account, chain: wallet.chain, to: tx.to, data: tx.data });
        const receipt = await browserEnsClient().waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") throw new Error(`Transaction reverted (${hash})`);
      }
      const warning = await postCert(certName!, address).then(
        () => undefined,
        (e: Error) => `The room server has not recorded it yet: ${e.message}`,
      );
      setDone({ certName: certName!, warning });
    } catch (e) {
      setError(registerErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const toggle = (s: string) => setSkills((cur) => (cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s]));

  if (done) {
    return (
      <main className={styles.page}>
        <header className="page-head"><h1>Register as a steerer</h1></header>
        <div className={`card ${styles.done}`}>
          <p className={styles.minted}>You're {done.certName}, score 0</p>
          <p className={styles.next}>Open a room from the <a href="/tasks">task list</a> and request to steer.</p>
          {done.warning && <p role="alert">{done.warning}</p>}
        </div>
      </main>
    );
  }

  return (
    <main className={styles.page}>
      <header className="page-head">
        <h1>Register as a steerer</h1>
        <p>
          Mint a certification name under {certParent()}. Rooms read your skills and score from it. You need a vouch from a
          certified member: ask one to vouch for your name and wallet on their <a href="/vouch">vouch page</a> and send you the link.
        </p>
      </header>
      <ChainGuard>
        {address && held && (
          <div className="card">
            <p className={styles.wallet}>Wallet <Identity address={address} /></p>
            <p role="status">{walletHasCertMessage(held)}</p>
            <p className={styles.next}>Open a room from the <a href="/tasks">task list</a> and request to steer.</p>
          </div>
        )}
        {address && held === null && (
          <form className={`card form ${styles.form}`} onSubmit={(e) => { e.preventDefault(); void register(); }}>
            <p className={styles.wallet}>Wallet <Identity address={address} /></p>
            {vouch ? (
              <div className={styles.vouch} aria-label="Vouch">
                <p className={styles.wallet}>
                  Vouched for by{" "}
                  {voucher?.ok ? <strong>{certNameOf(voucher.label)}</strong> : null} <Identity address={vouch.voucher} />
                </p>
                {voucher === undefined && <p role="status">Checking the voucher…</p>}
                {voucher && !voucher.ok && <p role="alert">{voucher.error}</p>}
                {problem && <p role="alert">{problem}</p>}
                <button type="button" onClick={() => { setVouch(null); setVoucher(undefined); setPaste(""); }}>Use another vouch</button>
              </div>
            ) : (
              <div className="field">
                <label htmlFor="register-vouch">Vouch link</label>
                <div className="input-group">
                  <input
                    id="register-vouch"
                    value={paste}
                    onChange={(e) => setPaste(e.target.value)}
                    placeholder="https://…/register?vouch=…"
                    autoComplete="off"
                  />
                  <button type="button" onClick={() => void loadVouch(paste)} disabled={!paste.trim()}>Use vouch</button>
                </div>
                {vouchError && <p role="alert">{vouchError}</p>}
              </div>
            )}
            <div className="field">
              <label htmlFor="register-name">Name</label>
              <div className="input-group">
                <input
                  id="register-name"
                  value={label}
                  onChange={(e) => { setTouched(true); setLabel(e.target.value.trim()); }}
                  readOnly={!!vouch}
                  placeholder="alice"
                  autoComplete="off"
                  aria-invalid={!!invalid || (!!certName && availability === "taken")}
                />
                <span className="input-suffix">.{certParent()}</span>
              </div>
              {vouch && <p className={styles.hint}>The vouch is for this name.</p>}
              {invalid && <p role="alert">{invalid}</p>}
              {certName && availability === "taken" && <p role="alert">{certName} is taken</p>}
              {certName && availability === "error" && <p role="alert">Could not check {certName}; try again.</p>}
            </div>
            <fieldset>
              <legend>Skills</legend>
              <div className="checks">
                {SKILLS.map((s) => (
                  <label key={s}>
                    <input type="checkbox" checked={skills.includes(s)} onChange={() => toggle(s)} /> {s}
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="button-row">
              <button type="submit" disabled={!canRegister}>{busy ? "Registering…" : "Register"}</button>
            </div>
            {error && <p role="alert">{error}</p>}
          </form>
        )}
      </ChainGuard>
    </main>
  );
}
