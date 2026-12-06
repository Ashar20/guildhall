/**
 * The animated ASCII scenes, one per card. Each is drawn for its own card (a room, a fleet tree, a vault, ...), on a
 * 56 x 19 grid, as a pure function of the time `t` in seconds. Everything shown is something the product does.
 */
import { AMBER, BLUE, GREEN, INK, MUTED, PURPLE, RED, bar, blink, box, cycle, hline, lines, mod, put, typed, vline, type Grid } from "./ascii";

type Scene = (g: Grid, t: number) => void;

/** A line from (x0, y0) down to (x1, y1) drawn with / \ | characters. */
function link(g: Grid, x0: number, y0: number, x1: number, y1: number, col = MUTED) {
  const steps = Math.max(1, y1 - y0);
  for (let i = 0; i < steps; i++) {
    const x = Math.round(x0 + ((x1 - x0) * (i + 0.5)) / steps);
    put(g, x, y0 + i, x1 < x0 - 1 ? "/" : x1 > x0 + 1 ? "\\" : "|", col);
  }
}

const rooms: Scene = (g, t) => {
  box(g, 1, 0, 54, 19);
  put(g, 3, 1, "vulnerablevault.rooms.guildhall.eth");
  put(g, 45, 1, "job #12", AMBER);
  hline(g, 2, 2, 52);
  put(g, 3, 3, "MEMBERS", MUTED);
  const who: [string, string, number][] = [["alice", "steering", GREEN], ["bob", "lead", BLUE], ["carol", "applied", AMBER]];
  who.forEach(([n, r, c], i) => {
    put(g, 3, 5 + i * 2, (Math.floor(t * 1.5 + i) % 2 ? "o " : "O ") + n, c);
    put(g, 12, 5 + i * 2, r, MUTED);
  });
  vline(g, 21, 3, 11, "|", MUTED);
  const c = cycle(t, 16);
  const msgs: [string, number][] = [["alice> check withdraw()", INK], ["agent> writing exploit test..", MUTED], ["forge> [PASS] test_exploit()", GREEN], ["lead > credit +3 to alice", AMBER]];
  msgs.forEach(([m, col], i) => put(g, 23, 4 + i * 2, typed(m, c, i * 3.2, 26), col));
  hline(g, 2, 14, 52);
  put(g, 3, 15, "steer>", MUTED);
  put(g, 10, 15, typed("look at the fee setter", c, 11, 9) + blink(t));
  put(g, 3, 17, "3 online · roles read from ENS on every message", MUTED);
};

const fleet: Scene = (g, t) => {
  const p = cycle(t + 3, 14);
  box(g, 20, 0, 16, 3);
  put(g, 22, 1, "audit.agents g1");
  put(g, 41, 1, "+75 avg", GREEN);
  // child A: spawned, rated badly, retired
  if (p >= 2) {
    link(g, 26, 3, 14, 6);
    const retired = p >= 9;
    box(g, 6, 6, 17, 3, retired ? MUTED : INK);
    put(g, 8, 7, p < 3.6 ? typed("spawning...", p, 2, 9) : retired ? "x audit-g2 x" : "audit-g2", retired ? MUTED : INK);
    if (p >= 4.5) put(g, 8, 9, retired ? "retired: -100 < 0" : "-100 avg", RED);
  }
  // child B: rated well, spawns a grandchild
  if (p >= 5.5) {
    link(g, 30, 3, 42, 6);
    box(g, 34, 6, 19, 3);
    put(g, 36, 7, "sentinel-g2");
    put(g, 36, 9, "+75 avg", GREEN);
  }
  if (p >= 10) {
    link(g, 44, 9, 44, 11);
    box(g, 36, 11, 17, 3, GREEN);
    put(g, 38, 12, p < 11.2 ? typed("spawning...", p, 10, 9) : "sentinel-g3");
    if (p >= 12) put(g, 38, 14, "1 lesson inherited", MUTED);
  }
  put(g, 2, 11, "spawn  avg >= +50", MUTED);
  put(g, 2, 12, "retire avg <  0", MUTED);
  put(g, 2, 14, "needs ratings from", MUTED);
  put(g, 2, 15, "2 jobs, 2 clients", MUTED);
  const s = p < 5.5 ? "reading ratings from the registry" : p < 10 ? "child inherits the parent's playbook" : "funding held for the owner";
  put(g, 2, 17, typed(s, p, p < 5.5 ? 0 : p < 10 ? 5.5 : 10, 30), AMBER);
};

const vault: Scene = (g, t) => {
  const p = cycle(t, 12);
  lines(g, 2, 2, ["    .-----------.", "  .'  .-------.  '.", " /   /   _|_   \\   \\", "|   |   ( O )   |   |", " \\   \\   '|'   /   /", "  '.  '-------'  .'", "    '-----------'"], INK);
  const spoke = ["_|_", "\\|/", "-+-", "/|\\"][mod(Math.floor(t * 3), 4)]!;
  put(g, 10, 4, spoke, AMBER);
  put(g, 3, 11, "fleet account", MUTED);
  put(g, 3, 12, "owner / bot / relayer", MUTED);
  vline(g, 24, 1, 17, "|", MUTED);
  put(g, 27, 1, "request #21 · 0.002 ETH");
  put(g, 27, 3, "status", MUTED);
  put(g, 35, 3, p < 9.5 ? "HELD" : "APPROVED", p < 9.5 ? AMBER : GREEN);
  put(g, 27, 5, "[" + bar(Math.min(1, p / 9.5), 16, "#", ".") + "]", p < 9.5 ? AMBER : GREEN);
  put(g, 27, 7, p < 9.5 ? `releases in 00:${String(Math.max(0, 59 - Math.floor(p * 6))).padStart(2, "0")}` : "executed: owner signed", MUTED);
  put(g, 27, 9, "bot: may request, not pay", MUTED);
  put(g, 27, 11, p >= 8 ? "owner " + (p < 9.5 ? "[ APPROVE ]" : "[x] signed") : "owner: awaiting review", p >= 8 ? GREEN : MUTED);
  if (p < 4 && Math.floor(t * 3) % 2 === 0) put(g, 27, 14, "bot pays itself: REFUSED", RED);
  else if (p < 4) put(g, 27, 14, "bot pays itself: ...", MUTED);
  else put(g, 27, 14, "refused on chain, 3 tries", MUTED);
};

const reentrancy: Scene = (g, t) => {
  const p = cycle(t, 10);
  const depth = Math.min(5, Math.floor(p * 1.2));
  const bal = Math.max(0, 100 - depth * 20);
  box(g, 2, 2, 17, 7);
  put(g, 4, 3, "VULNERABLE", MUTED);
  put(g, 4, 4, "VAULT");
  put(g, 4, 6, `balance ${String(bal).padStart(3)}`, bal === 0 ? RED : INK);
  put(g, 4, 7, "o ".repeat(Math.max(0, bal / 20)), AMBER);
  put(g, 3, 11, "withdraw() sends ETH before", MUTED);
  put(g, 3, 12, "it updates the balance", MUTED);
  for (let i = 0; i < depth; i++) {
    put(g, 24 + (i % 2) * 2, 2 + i * 2, "-> " + (i % 2 === 0 ? "vault.withdraw()" : "attacker.fallback()"), i === depth - 1 ? GREEN : MUTED);
  }
  if (depth === 0) put(g, 24, 2, "attacker.attack()" + blink(t, "_"), MUTED);
  if (bal === 0) put(g, 24, 15, Math.floor(t * 3) % 2 ? "[PASS] vault drained" : "[PASS] vault drained ", GREEN);
  else put(g, 24, 15, "test running" + ".".repeat(1 + (Math.floor(t * 3) % 3)), MUTED);
};

const setter: Scene = (g, t) => {
  box(g, 1, 1, 54, 6);
  put(g, 3, 2, "function setFee(uint256 f) external {");
  put(g, 3, 3, "    fee = f;");
  put(g, 3, 4, "}");
  put(g, 3, 5, "");
  put(g, 22, 3, Math.floor(t * 2) % 2 ? "<-- no onlyOwner" : "<--", RED);
  const callers = ["0x9a1f..e1", "0x44c0..07", "0xbeef..d2", "0x12ab..9c"];
  const c = cycle(t, 12);
  callers.forEach((a, i) => {
    const s = `${a}  setFee(9999)`;
    put(g, 3, 9 + i * 2, typed(s, c, i * 2.6, 24), MUTED);
    if (c > i * 2.6 + s.length / 24) put(g, 33, 9 + i * 2, "OK", GREEN);
  });
  put(g, 38, 9, "fee is now 9999", c > 2.4 ? RED : MUTED);
  put(g, 38, 11, c > 5 ? "fee is now 9999" : "", RED);
  put(g, 3, 17, "agent writes a test where a stranger sets the fee", MUTED);
};

const unchecked: Scene = (g, t) => {
  const p = cycle(t, 8);
  box(g, 2, 2, 16, 5);
  put(g, 4, 3, "payout()");
  put(g, 4, 4, "to.call(..)", MUTED);
  box(g, 38, 2, 16, 5, p > 4.6 ? RED : INK);
  put(g, 40, 3, "receiver");
  put(g, 40, 4, p > 4.6 ? "REVERT  X" : "...", p > 4.6 ? RED : MUTED);
  hline(g, 19, 4, 18, "=", MUTED);
  if (p < 4.6) put(g, 19 + Math.floor((p / 4.6) * 16), 4, "$", AMBER);
  else put(g, 36, 4, ">", MUTED);
  put(g, 3, 9, "(bool ok,) = to.call{value: v}(\"\");");
  put(g, 3, 10, "balance[msg.sender] -= v;", p > 4.6 ? RED : INK);
  put(g, 3, 12, p > 4.6 ? "ok == false, never checked" : "ok is never read", p > 4.6 ? RED : MUTED);
  put(g, 3, 13, p > 6 ? "the balance was debited anyway" : "", RED);
  put(g, 3, 17, "steer: ask whether the return value is ignored", MUTED);
};

const rounding: Scene = (g, t) => {
  const n = 1 + (Math.floor(t * 0.9) % 6);
  put(g, 3, 1, "shares = assets * supply / total", MUTED);
  put(g, 3, 3, "deposit 1 wei -> shares 0.99");
  put(g, 3, 4, "               stored      0", RED);
  put(g, 3, 6, "lost to rounding:", MUTED);
  put(g, 21, 6, (n * 0.99).toFixed(2) + " wei", RED);
  for (let i = 0; i < 6; i++) put(g, 3, 8 + i, "|" + "#".repeat(i < n ? 18 : 0) + (i < n ? "" : ".".repeat(1)), i < n ? AMBER : MUTED);
  put(g, 3, 15, "withdraw after many deposits returns less", MUTED);
  put(g, 3, 17, "steer: try a deposit, withdraw sequence", MUTED);
  put(g, 36, 8, `n = ${n}`, BLUE);
};

const stale: Scene = (g, t) => {
  box(g, 1, 0, 54, 19);
  put(g, 3, 1, "ETH / USD", MUTED);
  put(g, 44, 1, Math.floor(t * 2) % 2 ? "STALE" : "     ", RED);
  hline(g, 2, 3, 52, ".", MUTED);
  const cut = 28;
  for (let x = 0; x < 50; x++) {
    const live = Math.round(7 + 3 * Math.sin(x * 0.4 + t * 1.3) + 1.5 * Math.sin(x * 0.9 - t));
    const y = x < cut ? 4 + Math.max(0, Math.min(9, live)) : 4 + Math.round(7 + 3 * Math.sin(cut * 0.4 + 1) );
    put(g, 3 + x, y, x < cut ? "*" : "_", x < cut ? GREEN : RED);
  }
  put(g, 3 + cut - 1, 15, "^ oracle stopped here", RED);
  const now = 6 * 60 + 12 + Math.floor(t * 20);
  put(g, 3, 17, `last update 06:00   now ${String(Math.floor(now / 60) % 24).padStart(2, "0")}:${String(now % 60).padStart(2, "0")}`, MUTED);
};

const loop: Scene = (g, t) => {
  const p = cycle(t, 9);
  const gas = Math.min(1, p / 7.2);
  const out = gas >= 1;
  lines(g, 3, 2, ["for (i = 0; i < users.length; i++) {", "    pay(users[i]);", "}"]);
  put(g, 42, 3, "<-", out ? RED : AMBER);
  put(g, 3, 7, "users.length", MUTED);
  put(g, 17, 7, "1,204");
  put(g, 3, 9, "i", MUTED);
  put(g, 17, 9, String(Math.min(1204, Math.floor(p * 175))).padStart(5), out ? RED : INK);
  put(g, 3, 12, "gas");
  put(g, 8, 12, "[" + bar(gas, 30, "#", ".") + "]", out ? RED : AMBER);
  put(g, 41, 12, `${Math.round(gas * 100)}%`, out ? RED : MUTED);
  if (out) put(g, 3, 15, Math.floor(t * 3) % 2 ? "OUT OF GAS: the call can never finish" : "OUT OF GAS", RED);
  else put(g, 3, 15, "the list only ever grows", MUTED);
  put(g, 3, 17, "steer: loop over a growing list", MUTED);
};

const post: Scene = (g, t) => {
  const p = cycle(t, 6);
  box(g, 2, 1, 20, 7);
  put(g, 4, 2, "Vault.sol", INK);
  lines(g, 4, 4, ["contract Vault {", "  // target", "}"], MUTED);
  put(g, 25, 3, "reward 100 tUSD", AMBER);
  put(g, 25, 4, "lead fee  5%", MUTED);
  put(g, 25, 5, "signs CreateJob + permit", MUTED);
  const y = 7 + Math.min(5, Math.floor(p * 2.6));
  if (p < 3) put(g, 36, y, "(T)", AMBER);
  box(g, 28, 12, 22, 5, p >= 3 ? GREEN : INK);
  put(g, 30, 13, "ESCROW  (Tachi)");
  put(g, 30, 15, p >= 3 ? "100 tUSD locked" : "waiting for lead", p >= 3 ? GREEN : MUTED);
  put(g, 3, 11, "client", MUTED);
  put(g, 3, 12, p < 3 ? "o  signing..." : "o/ posted", p < 3 ? MUTED : GREEN);
  put(g, 3, 14, "released only when the", MUTED);
  put(g, 3, 15, "lead approves the job", MUTED);
};

const register: Scene = (g, t) => {
  const p = cycle(t, 8);
  box(g, 3, 1, 36, 11);
  put(g, 5, 2, "CERTIFICATION", MUTED);
  put(g, 5, 4, typed("alice.certified.guildhall.eth", p, 0.3, 26));
  put(g, 5, 6, "skills  security", MUTED);
  put(g, 5, 7, "status  " + (p > 3.6 ? "active" : "pending"), p > 3.6 ? GREEN : AMBER);
  put(g, 5, 9, `guild.score  ${p > 5.5 ? 3 : 0}`, p > 5.5 ? GREEN : MUTED);
  if (p > 3 && p < 7.5) {
    const j = p < 3.4 ? -1 : 0;
    put(g, 26 + j, 9 + j, "[ CERTIFIED ]", p > 3.4 ? GREEN : MUTED);
  }
  put(g, 42, 3, "vouched by", MUTED);
  put(g, 42, 4, "bob.certified", BLUE);
  put(g, 42, 5, "(score >= 10)", MUTED);
  put(g, 42, 8, "one cert", MUTED);
  put(g, 42, 9, "per wallet", MUTED);
  put(g, 3, 14, "your name is your reputation:", MUTED);
  put(g, 3, 15, "every room reads it from ENS", MUTED);
};

const steer: Scene = (g, t) => {
  const p = cycle(t, 7);
  put(g, 3, 3, "o", INK);
  put(g, 3, 4, "/|\\", INK);
  put(g, 3, 5, "/ \\", INK);
  put(g, 3, 7, "alice", MUTED);
  box(g, 7, 1, 25, 3, p < 1.5 ? MUTED : INK);
  put(g, 9, 2, typed("check withdraw()", p, 0, 12));
  if (p > 1.6 && p < 3.6) put(g, 33 + Math.floor((p - 1.6) * 7), 2, ">>>", AMBER);
  lines(g, 44, 2, [" [o_o] ", " /|_|\\ ", "  / \\  "], p > 3.6 ? GREEN : INK);
  put(g, 44, 6, "agent", MUTED);
  const spin = "|/-\\"[mod(Math.floor(t * 8), 4)]!;
  put(g, 36, 9, p < 3.6 ? "" : p < 5.4 ? spin + " writing exploit test" : "[PASS] steer confirmed", p < 5.4 ? MUTED : GREEN);
  put(g, 3, 12, "a steer is a hypothesis:", MUTED);
  put(g, 3, 13, "the agent confirms it,", MUTED);
  put(g, 3, 14, "contradicts it, or leaves it", MUTED);
  put(g, 3, 15, "unverified", MUTED);
  put(g, 3, 17, "every steer is signed, EIP-712", MUTED);
};

const prove: Scene = (g, t) => {
  const p = cycle(t, 9);
  put(g, 3, 1, "$ forge test", MUTED);
  put(g, 3, 3, p > 1 ? "[PASS] test_exploit_withdraw()" : "running" + blink(t, "_"), p > 1 ? GREEN : MUTED);
  put(g, 3, 5, p > 2.2 ? "lead credits J1-1: +3 to alice" : "", AMBER);
  put(g, 3, 6, p > 3.2 ? "lead approves -> releaseBySig" : "", INK);
  const k = Math.min(1, Math.max(0, (p - 4) / 3));
  const rows: [string, number, number][] = [["platform", 10, BLUE], ["steerers", 30, GREEN], ["lead", 5, AMBER], ["agent owner", 55, PURPLE]];
  rows.forEach(([n, v, c], i) => {
    put(g, 3, 9 + i * 2, n, MUTED);
    put(g, 16, 9 + i * 2, bar(k * v / 55, 24, "#", "."), c);
    put(g, 42, 9 + i * 2, `${Math.round(v * k)} tUSD`, c);
  });
};

const approve: Scene = (g, t) => {
  const p = cycle(t, 9);
  box(g, 3, 1, 34, 9);
  put(g, 5, 2, "LEAD REVIEW", MUTED);
  const items = ["finding J1-1 proven by forge", "steer matches the finding", "credit signed + attested", "payout split checked"];
  items.forEach((s, i) => put(g, 5, 4 + i, (p > 1 + i * 1.3 ? "[x] " : "[ ] ") + s, p > 1 + i * 1.3 ? GREEN : MUTED));
  const ready = p > 6.4;
  put(g, 42, 3, ready ? "[ APPROVE ]" : "[ wait... ]", ready ? GREEN : MUTED);
  put(g, 42, 5, ready && p > 7.4 ? "released" : "", GREEN);
  put(g, 3, 13, "or reject: the lead fee is paid", MUTED);
  put(g, 3, 14, "and the rest is refunded", MUTED);
  put(g, 3, 16, "past the deadline anyone can refund the client", MUTED);
};

const wallet: Scene = (g, t) => {
  put(g, 3, 1, "signTypedData  Steer", MUTED);
  lines(g, 3, 3, ["room    vault-ab12.rooms…", "job     12", "text    check withdraw()", "nonce   random, single use", "expiry  short"], MUTED);
  put(g, 36, 3, "o--+", AMBER);
  put(g, 36, 4, "  |", AMBER);
  for (let r = 0; r < 5; r++) {
    const seed = Math.floor(t * 4) + r * 7;
    const hex = Array.from({ length: 14 }, (_, i) => "0123456789abcdef"[mod(seed * (i + 3) * 7 + i * 11, 16)]).join("");
    put(g, 3, 10 + r * 1, "0x" + hex, r === 4 ? GREEN : MUTED);
  }
  put(g, 20, 14, "<- signature", GREEN);
  put(g, 3, 17, "your key signs; the server never sees it", MUTED);
};

const server: Scene = (g, t) => {
  const p = cycle(t, 6);
  box(g, 1, 6, 13, 5);
  put(g, 3, 8, "wallet");
  box(g, 20, 3, 17, 11);
  put(g, 22, 4, "room server");
  const checks = ["sig ok", "ENS role ok", "nonce fresh", "relays to Tachi"];
  checks.forEach((s, i) => put(g, 22, 6 + i * 2, (p > 1 + i * 1.1 ? "[x] " : "[ ] ") + s, p > 1 + i * 1.1 ? GREEN : MUTED));
  box(g, 43, 6, 12, 5);
  put(g, 45, 8, "Tachi");
  hline(g, 14, 8, 6, "-", MUTED);
  hline(g, 37, 8, 6, "-", MUTED);
  put(g, 14 + Math.floor((p % 1.6) * 3.4), 8, ">", AMBER);
  if (p > 5) put(g, 38 + Math.floor((p - 5) * 4), 8, ">", GREEN);
  put(g, 3, 16, "it can refuse or delay, not sign for anyone", MUTED);
};

const ens: Scene = (g, t) => {
  const rows: [string, number][] = [["guildhall.eth", 0], ["certified.guildhall.eth", 2], ["alice.certified…", 4], ["rooms.guildhall.eth", 2], ["vault-ab12.rooms…", 4], ["agents.guildhall.eth", 2], ["audit.agents…", 4]];
  const on = Math.floor(t * 1.2) % rows.length;
  rows.forEach(([n, ind], i) => {
    put(g, 3 + ind, 1 + i * 2, (ind ? "+- " : "") + n, i === on ? GREEN : INK);
  });
  put(g, 38, 1, "ENSv2", MUTED);
  const recs: Record<number, string[]> = { 2: ["guild.score  27", "guild.status active"], 4: ["guild.rules ..."], 6: ["payment-preference", "agent-registration"] };
  const r = recs[on] ?? ["names are the identity", "layer for the whole app"];
  r.forEach((s, i) => put(g, 38, 3 + i, s, GREEN));
  put(g, 38, 8, "roles read live,", MUTED);
  put(g, 38, 9, "every message", MUTED);
  put(g, 38, 12, "text records", MUTED);
  put(g, 38, 13, "hold the rules", MUTED);
};

const chain: Scene = (g, t) => {
  const off = Math.floor(t * 6) % 14;
  for (let i = -1; i < 5; i++) {
    const x = 2 + i * 14 - off;
    if (x < -12 || x > 55) continue;
    box(g, x, 3, 11, 5, i === 3 ? GREEN : INK);
    put(g, x + 2, 4, `blk ${2099083 + Math.floor(t / 2.3) + i}`.slice(0, 9), MUTED);
    put(g, x + 2, 6, ["create", "credit", "release", "rate", "create"][mod(i + 1 + Math.floor(t / 2.3), 5)]!, i === 3 ? GREEN : MUTED);
    if (i < 4) put(g, x + 11, 5, "--", MUTED);
  }
  put(g, 3, 10, "Bitcoin Signet · EVM via Tachi", MUTED);
  put(g, 3, 12, "AgentRegistry   agents + ratings", INK);
  put(g, 3, 13, "GuildEscrow     reward + split", INK);
  put(g, 3, 14, "gas is paid in sats", MUTED);
  put(g, 3, 16, "no bridge, no wrapper", MUTED);
};

export const SCENES = { rooms, fleet, vault, reentrancy, setter, unchecked, rounding, stale, loop, post, register, steer, prove, approve, wallet, server, ens, chain } satisfies Record<string, Scene>;
export type SceneName = keyof typeof SCENES;
