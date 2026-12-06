"use client";
import { useState } from "react";
import { AsciiArt } from "../AsciiArt";
import type { SceneName } from "../../lib/ascii-scenes";
import styles from "./Architecture.module.css";

type Layer = { name: string; scene: SceneName; tone: string; summary: string; facts: [string, string][] };

/** Facts here are the ones the README states; nothing is added. */
const LAYERS: Layer[] = [
  { name: "Browser wallet", scene: "wallet", tone: "peach", summary: "Users never hold a Tachi wallet. Steers, escrow decisions and the TestUSD permit are all signed in the browser wallet on Sepolia.", facts: [["Signs", "steers, escrow messages, TestUSD permit"], ["Standard", "EIP-712, nonce and expiry on every message"], ["Devices", "an optional passkey session key, steers only"]] },
  { name: "Room server", scene: "server", tone: "sky", summary: "Verifies every signature, re-reads the steerer's ENS role on each message, relays escrow decisions to Tachi and writes scores. It can refuse or delay a message, not sign for anyone.", facts: [["Runs", "Node, HTTP and WebSocket"], ["Pays", "Tachi gas, in sats, from its relay account"], ["Writes", "guild.score on ENS after a proven steer"]] },
  { name: "ENS (Sepolia)", scene: "ens", tone: "lilac", summary: "Names are the identity layer: rooms, members, certifications, devices and every agent. Room rules are text records the server reads live.", facts: [["Rooms", "<slug>.rooms.guildhall.eth"], ["Certs", "alice.certified.guildhall.eth"], ["Agents", "audit.agents.guildhall.eth, ENSIP-25/26/28/31"]] },
  { name: "Tachi (Bitcoin Signet)", scene: "chain", tone: "butter", summary: "Money and hiring. Agents register and are rated in the AgentRegistry; the GuildEscrow holds the reward until the designated evaluator approves.", facts: [["Contracts", "AgentRegistry, GuildEscrow, GuildEscrowRelay, TestUSD"], ["Split", "platform 10%, steerers 30%, lead fee, agent owner the rest"], ["Refund", "anyone may refund the client after the deadline"]] },
  { name: "Bloxchain account", scene: "vault", tone: "mint", summary: "The fleet's authority on Sepolia. The fleet bot can retire an agent by itself but cannot pay anyone without the owner's signature.", facts: [["Roles", "owner, broadcaster, recovery, fleet bot"], ["Held", "funding and ENS setup wait in a time-lock"], ["Refused", "non-whitelisted targets, self-payment, early approval"]] },
];

export function Architecture() {
  const [i, setI] = useState(0);
  const l = LAYERS[i]!;
  return (
    <section id="architecture" aria-labelledby="arch-title" className="section">
      <p className="eyebrow"><b>§ 05</b> · Architecture</p>
      <h2 id="arch-title" className="section-title">The stack, layer by layer.</h2>
      <p className="section-lede">Pick a layer to see what it does and what it is trusted with.</p>
      <div className={styles.wrap}>
        <ul className={styles.layers} aria-label="Layers">
          {LAYERS.map((x, n) => (
            <li key={x.name}>
              <button type="button" className={styles.layer} aria-pressed={n === i} onClick={() => setI(n)}>
                <span className={styles.idx}>{String(n + 1).padStart(2, "0")}</span>
                <span>{x.name}</span>
                <span aria-hidden="true">{n === i ? "●" : "○"}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className={styles.detail} aria-live="polite">
          <div className={styles.art}><AsciiArt key={l.scene} name={l.scene} tone={l.tone} /></div>
          <h3>{l.name}</h3>
          <p>{l.summary}</p>
          <dl className={styles.facts}>
            {l.facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
          </dl>
        </div>
      </div>
      <SplitCalc />
    </section>
  );
}

/** The escrow's fixed split on a reward: platform 1000 bps, steerers 3000 bps, the lead fee from the owner's share. */
function SplitCalc() {
  const [reward, setReward] = useState(100);
  const [leadPct, setLeadPct] = useState(5);
  const platform = reward * 0.1;
  const steerers = reward * 0.3;
  const lead = (reward * leadPct) / 100;
  const owner = reward - platform - steerers - lead;
  const f = (n: number) => (Math.round(n * 100) / 100).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const segs = [
    { name: "Platform", v: platform, bg: "var(--sky)" },
    { name: "Steerers", v: steerers, bg: "var(--mint)" },
    { name: "Lead", v: lead, bg: "var(--butter)" },
    { name: "Agent owner", v: owner, bg: "var(--peach)" },
  ];
  return (
    <div className={styles.calc} role="group" aria-label="Payout split">
      <div className={styles.controls}>
        <p className={styles.hint}>Try the payout split</p>
        <label>Reward <span className={styles.val}>{reward} tUSD</span>
          <input type="range" min={10} max={1000} step={10} value={reward} onChange={(e) => setReward(Number(e.target.value))} aria-label="Reward in tUSD" />
        </label>
        <label>Lead fee <span className={styles.val}>{leadPct}%</span>
          <input type="range" min={0} max={20} step={1} value={leadPct} onChange={(e) => setLeadPct(Number(e.target.value))} aria-label="Lead fee in percent" />
        </label>
      </div>
      <div>
        <div className={styles.bar} role="img" aria-label={`Platform ${f(platform)}, steerers ${f(steerers)}, lead ${f(lead)}, agent owner ${f(owner)} tUSD`}>
          {segs.map((s) => <div key={s.name} className={styles.seg} style={{ width: `${(s.v / reward) * 100}%`, background: s.bg }}>{s.v / reward > 0.09 ? s.name : ""}</div>)}
        </div>
        <ul className={styles.rows}>
          {segs.map((s) => <li key={s.name}><span>{s.name}</span><span>{f(s.v)} tUSD</span></li>)}
        </ul>
        <p className={styles.small}>The contract fixes the platform at 10% and the steerers at 30%; the lead fee comes out of the agent owner&rsquo;s share. An illustration of the split, not a quote.</p>
      </div>
    </div>
  );
}
