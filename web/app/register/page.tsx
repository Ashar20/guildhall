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
import { SKILLS, certNameOf, checkAvailable, labelError, postCert, registerTxs } from "../../lib/register";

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
  const [done, setDone] = useState<{ certName: string; warning?: string } | null>(null);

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
  const canRegister = !!certName && availability === "available" && skills.length > 0 && !busy;

  async function register() {
    if (!canRegister || !address) return;
    setError(null);
    setBusy(true);
    try {
      if (chainId !== SEPOLIA_CHAIN_ID) throw new WrongChain(chainId);
      if (!wallet?.account) throw new Error("Wallet not connected");
      for (const tx of registerTxs(label, address, skills)) {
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
      setError((e as { shortMessage?: string }).shortMessage ?? (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const toggle = (s: string) => setSkills((cur) => (cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s]));

  if (done) {
    return (
      <main>
        <h1>Register as a steerer</h1>
        <p>You're {done.certName}, score 0</p>
        {done.warning && <p role="alert">{done.warning}</p>}
      </main>
    );
  }

  return (
    <main>
      <h1>Register as a steerer</h1>
      <p>Mint a certification name under {certParent()}. Rooms read your skills and score from it.</p>
      <ChainGuard>
        {address && (
          <form onSubmit={(e) => { e.preventDefault(); void register(); }}>
            <p><Identity address={address} /></p>
            <p>
              <label>
                Name{" "}
                <input
                  value={label}
                  onChange={(e) => { setTouched(true); setLabel(e.target.value.trim()); }}
                  placeholder="alice"
                  autoComplete="off"
                />
              </label>{" "}
              .{certParent()}
            </p>
            {invalid && <p role="alert">{invalid}</p>}
            {certName && availability === "taken" && <p role="alert">{certName} is taken</p>}
            {certName && availability === "error" && <p role="alert">Could not check {certName}; try again.</p>}
            <fieldset>
              <legend>Skills</legend>
              {SKILLS.map((s) => (
                <label key={s} style={{ marginRight: "1rem" }}>
                  <input type="checkbox" checked={skills.includes(s)} onChange={() => toggle(s)} /> {s}
                </label>
              ))}
            </fieldset>
            <p>
              <button type="submit" disabled={!canRegister}>{busy ? "Registering…" : "Register"}</button>
            </p>
            {error && <p role="alert">{error}</p>}
          </form>
        )}
      </ChainGuard>
    </main>
  );
}
