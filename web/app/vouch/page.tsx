"use client";
import { useEffect, useState } from "react";
import { isAddress, isAddressEqual, type Address } from "viem";
import { useAccount, useWalletClient } from "wagmi";
import { ChainGuard } from "../../components/ChainGuard";
import { Identity } from "../../components/Identity";
import { browserEnsClient } from "../../lib/ens-client";
import { WrongChain } from "../../lib/signer";
import { config } from "../../lib/config";
import { SEPOLIA_CHAIN_ID } from "../../lib/wagmi";
import {
  VOUCH_TTL_S,
  certNameOf,
  certOfWallet,
  checkAvailable,
  labelError,
  signVouch,
  voucherStanding,
  vouchLink,
  vouchRules,
  type Vouch,
} from "../../lib/register";
import styles from "./page.module.css";

type Standing = { ok: true; label: string } | { ok: false; error: string };
type Rules = { minScore: bigint; maxVouches: bigint; used: bigint | null };

/** Read at render, so a build without env (config throws) still prerenders. */
function certParent(): string {
  try {
    return config.certParent;
  } catch {
    return "(NEXT_PUBLIC_CERT_PARENT not set)";
  }
}

/** A certified member vouches for an applicant's (name, wallet) and shares the resulting /register link. */
export default function VouchPage() {
  const { address, chainId } = useAccount();
  const { data: wallet } = useWalletClient();
  const [standing, setStanding] = useState<Standing | undefined>(undefined);
  const [rules, setRules] = useState<Rules | null>(null);
  const [label, setLabel] = useState("");
  const [owner, setOwner] = useState("");
  const [warning, setWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<{ vouch: Vouch; link: string } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!address) return;
    let live = true;
    setStanding(undefined);
    const c = browserEnsClient();
    voucherStanding(c, address).then((s) => { if (live) setStanding(s); });
    vouchRules(c, address).then((r) => { if (live) setRules(r); }, () => { if (live) setRules(null); });
    return () => { live = false; };
  }, [address]);

  const badLabel = label ? labelError(label) : null;
  const ownerOk = isAddress(owner);
  const badOwner = owner && !ownerOk ? "Enter the applicant's wallet address (0x…)" : ownerOk && address && isAddressEqual(owner as Address, address) ? "You can't vouch for your own wallet" : null;

  // Heads-up checks (the registrar enforces them anyway): the name is free, the wallet has no cert yet.
  useEffect(() => {
    setWarning(null);
    if (!label || badLabel || !ownerOk) return;
    let live = true;
    const t = setTimeout(() => {
      const c = browserEnsClient();
      Promise.all([checkAvailable(c, label), certOfWallet(c, owner as Address)])
        .then(([free, held]) => {
          if (!live) return;
          if (held) setWarning(`That wallet already holds ${certNameOf(held)}, so it can't register another`);
          else if (!free) setWarning(`${certNameOf(label)} is taken`);
        })
        .catch(() => {});
    }, 300);
    return () => { live = false; clearTimeout(t); };
  }, [label, owner, badLabel, ownerOk]);

  const canSign = !!standing?.ok && !!label && !badLabel && ownerOk && !badOwner && !warning && !busy;

  async function sign() {
    if (!canSign) return;
    setError(null);
    setBusy(true);
    try {
      if (chainId !== SEPOLIA_CHAIN_ID) throw new WrongChain(chainId);
      if (!wallet?.account) throw new Error("Wallet not connected");
      const vouch = await signVouch(wallet, label, owner as Address);
      setMade({ vouch, link: vouchLink(vouch, window.location.origin) });
    } catch (e) {
      setError((e as { shortMessage?: string }).shortMessage ?? (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!made) return;
    try {
      await navigator.clipboard.writeText(made.link);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const left = rules && rules.used !== null ? rules.maxVouches - rules.used : null;

  return (
    <main className={styles.page}>
      <header className="page-head">
        <h1>Vouch for a steerer</h1>
        <p>
          New steerers can only register with a vouch from a certified member
          {rules ? ` whose score is at least ${rules.minScore}` : ""}. Each member has {rules ? String(rules.maxVouches) : "a few"} vouches;
          the new cert records who vouched for it.
        </p>
      </header>
      <ChainGuard>
        {address && made && (
          <div className={`card ${styles.done}`}>
            <p>
              You vouched for <strong>{certNameOf(made.vouch.label)}</strong> for wallet <Identity address={made.vouch.owner} />. Send them this
              link; it works for {Math.round(VOUCH_TTL_S / 86400)} days and only from that wallet.
            </p>
            <label htmlFor="vouch-link">Register link</label>
            <input id="vouch-link" className={styles.link} readOnly value={made.link} onFocus={(e) => e.currentTarget.select()} />
            <div className="button-row">
              <button type="button" onClick={() => void copy()}>{copied ? "Copied" : "Copy link"}</button>
              <button type="button" onClick={() => { setMade(null); setCopied(false); setLabel(""); setOwner(""); }}>Vouch for someone else</button>
            </div>
          </div>
        )}
        {address && !made && (
          <form className={`card form ${styles.form}`} onSubmit={(e) => { e.preventDefault(); void sign(); }}>
            <p className={styles.wallet}>Wallet <Identity address={address} /></p>
            {standing === undefined && <p role="status">Checking your certification…</p>}
            {standing?.ok && (
              <p className={styles.standing}>
                You're {certNameOf(standing.label)}{left !== null ? `, ${left} of ${rules!.maxVouches} vouches left` : ""}.
              </p>
            )}
            {standing && !standing.ok && (
              <p role="alert">
                You can&apos;t vouch: {standing.error}.
              </p>
            )}
            <div className="field">
              <label htmlFor="vouch-name">Applicant's name</label>
              <div className="input-group">
                <input id="vouch-name" value={label} onChange={(e) => setLabel(e.target.value.trim())} placeholder="alice" autoComplete="off" aria-invalid={!!badLabel} />
                <span className="input-suffix">.{certParent()}</span>
              </div>
              {badLabel && <p role="alert">{badLabel}</p>}
            </div>
            <div className="field">
              <label htmlFor="vouch-wallet">Applicant's wallet</label>
              <input id="vouch-wallet" value={owner} onChange={(e) => setOwner(e.target.value.trim())} placeholder="0x…" autoComplete="off" aria-invalid={!!badOwner} />
              {badOwner && <p role="alert">{badOwner}</p>}
              {warning && <p role="alert">{warning}</p>}
            </div>
            <div className="button-row">
              <button type="submit" disabled={!canSign}>{busy ? "Signing…" : "Sign vouch"}</button>
            </div>
            {error && <p role="alert">{error}</p>}
          </form>
        )}
      </ChainGuard>
    </main>
  );
}
