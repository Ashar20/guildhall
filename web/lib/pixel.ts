/**
 * Small animated pixel-art scenes, drawn procedurally on a 64 x 40 canvas that is scaled up without smoothing (the
 * same style as the hero castle). Each scene is a pure function of time `t` in seconds: boxes, discs, lines and
 * Bayer-dithered fills only, flat pastel colours, no gradients. One scene per card, each showing what the card says.
 */
import { threshold } from "./dither";

export const PW = 64;
export const PH = 40;

const C = {
  ink: "#26262b", paper: "#fffdf8", gray: "#c9c5b6", grayD: "#8b8a96",
  gold: "#dfc35e", goldL: "#fbf0bd", mint: "#b9e3cb", mintD: "#6fb28f", sky: "#d3e6fb", skyD: "#8fb5e0",
  lilac: "#e2d9f8", lilacD: "#a99be0", rose: "#f9d6e2", roseD: "#e096b3", peach: "#ffdcc9", peachD: "#eba583",
  wood: "#b08c66", woodL: "#e6c9aa", red: "#b0402c", skin: "#f3d3b8",
} as const;

type P = CanvasRenderingContext2D;
export type PixelScene = (c: P, t: number) => void;

const px = (c: P, x: number, y: number, col: string) => { c.fillStyle = col; c.fillRect(Math.round(x), Math.round(y), 1, 1); };
const rect = (c: P, x: number, y: number, w: number, h: number, col: string) => { c.fillStyle = col; c.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h)); };
const frame = (c: P, x: number, y: number, w: number, h: number, fill: string, line: string = C.ink) => { rect(c, x, y, w, h, line); rect(c, x + 1, y + 1, w - 2, h - 2, fill); };

function disc(c: P, cx: number, cy: number, r: number, fill: string, line: string = C.ink) {
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
    const d = Math.hypot(dx, dy);
    if (d <= r + 0.2) px(c, cx + dx, cy + dy, d > r - 1 ? line : fill);
  }
}

function seg(c: P, x0: number, y0: number, x1: number, y1: number, col: string) {
  x0 = Math.round(x0); y0 = Math.round(y0); x1 = Math.round(x1); y1 = Math.round(y1);
  const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    px(c, x0, y0, col);
    if (x0 === x1 && y0 === y1) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x0 += sx; }
    if (e2 <= dx) { err += dx; y0 += sy; }
  }
}

/** Draw a polyline up to a fraction of its length (a stroke being drawn). */
function poly(c: P, pts: [number, number][], frac: number, col: string) {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]);
  let left = frac * total;
  for (let i = 1; i < pts.length && left > 0; i++) {
    const [x0, y0] = pts[i - 1]!, [x1, y1] = pts[i]!;
    const len = Math.hypot(x1 - x0, y1 - y0) || 1;
    const k = Math.min(1, left / len);
    seg(c, x0, y0, x0 + (x1 - x0) * k, y0 + (y1 - y0) * k, col);
    left -= len;
  }
}

/** A flat Bayer-dithered patch between two colours. */
function dither(c: P, x: number, y: number, w: number, h: number, a: string, b: string, level: number) {
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) px(c, x + i, y + j, level > threshold(x + i, y + j) ? b : a);
}

const coin = (c: P, x: number, y: number) => { disc(c, x, y, 3, C.gold); px(c, x - 1, y - 1, C.goldL); };
const ease = (u: number) => u * u * (3 - 2 * u);
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const cyc = (t: number, len: number) => (((t % len) + len) % len) / len;

function person(c: P, x: number, y: number, body: string, step = 0) {
  disc(c, x, y - 7, 2, C.skin);
  rect(c, x - 2, y - 4, 5, 5, body); rect(c, x - 2, y - 4, 5, 1, C.ink);
  rect(c, x - 2 + (step % 2), y + 1, 2, 3, C.ink); rect(c, x + 1 - (step % 2), y + 1, 2, 3, C.ink);
}

function chest(c: P, x: number, y: number, w: number, h: number, lid: number) {
  frame(c, x, y + 3, w, h - 3, C.woodL);
  rect(c, x + 1, y + 6, w - 2, 1, C.wood);
  rect(c, x + w / 2 - 1, y + 5, 3, 3, C.gold);
  const lift = Math.round((1 - lid) * 4);
  frame(c, x, y - lift, w, 4, C.wood);
}

// ---- Principles --------------------------------------------------------------------------------------------------

/** Proof before pay: a test passes, a coin hops into the chest. */
const proof: PixelScene = (c, t) => {
  const u = cyc(t, 4.5);
  frame(c, 5, 6, 32, 26, C.paper);
  rect(c, 6, 7, 30, 4, C.lilac);
  px(c, 8, 9, C.ink); px(c, 11, 9, C.ink); px(c, 14, 9, C.ink);
  [0, 1, 2].forEach((i) => rect(c, 9, 14 + i * 5, 11 + ((i * 5) % 9), 2, C.gray));
  poly(c, [[25, 25], [28, 28], [34, 19]], clamp01(u / 0.3), C.mintD);
  if (u > 0.3) poly(c, [[26, 25], [28, 27], [33, 20]], 1, C.mintD);
  if (u > 0.45 && u < 0.92) {
    const v = (u - 0.45) / 0.35;
    coin(c, 40 + ease(clamp01(v)) * 14, 25 - Math.sin(clamp01(v) * Math.PI) * 13);
  }
  chest(c, 48, 27, 13, 10, u > 0.8 ? 1 : 0.2);
  if (u > 0.8) for (let i = 0; i < 3; i++) px(c, 50 + i * 4, 25 - (i % 2), C.goldL);
};

/** Roles live on ENS: a name badge is checked, then members appear. */
const roles: PixelScene = (c, t) => {
  const u = cyc(t, 6);
  const ox = Math.round(Math.sin(t * 1.4) * 1);
  frame(c, 7 + ox, 4, 26, 32, C.paper);
  rect(c, 8 + ox, 5, 24, 5, C.sky);
  disc(c, 20 + ox, 18, 5, C.skin);
  rect(c, 13 + ox, 25, 14, 6, C.lilacD); rect(c, 13 + ox, 25, 14, 1, C.ink);
  rect(c, 11 + ox, 33 - 1, 18, 1, C.gray);
  if (u > 0.25 && u < 0.9) { disc(c, 31 + ox, 8, 4, C.mint, C.mintD); poly(c, [[29 + ox, 8], [31 + ox, 10], [34 + ox, 6]], 1, C.ink); }
  const tones = [C.mint, C.sky, C.peach];
  tones.forEach((tone, i) => {
    if (u > 0.2 + i * 0.18) { frame(c, 40, 6 + i * 11, 20, 9, tone); disc(c, 45, 10 + i * 11, 2, C.skin); rect(c, 49, 9 + i * 11, 8, 2, C.ink); }
  });
};

/** The server can't sign for you: your key draws a signature, the server's copy attempt is refused. */
const sign: PixelScene = (c, t) => {
  const u = cyc(t, 6);
  frame(c, 4, 8, 30, 22, C.paper);
  const pts: [number, number][] = [];
  for (let x = 8; x <= 29; x += 1) pts.push([x, 20 + Math.sin(x * 0.7) * 4 - (x - 8) * 0.05]);
  poly(c, pts, clamp01(u / 0.4), C.ink);
  const head = pts[Math.min(pts.length - 1, Math.floor(clamp01(u / 0.4) * (pts.length - 1)))]!;
  if (u < 0.45) { seg(c, head[0], head[1], head[0] + 5, head[1] - 7, C.gold); rect(c, head[0] + 5, head[1] - 8, 2, 2, C.peachD); }
  rect(c, 8, 26, 22, 1, C.gray);
  frame(c, 44, 8, 16, 24, C.sky);
  [0, 1, 2].forEach((i) => rect(c, 47, 12 + i * 4, 10, 2, C.skyD));
  frame(c, 49, 24, 6, 5, C.gold); rect(c, 50, 21, 1, 3, C.ink); rect(c, 53, 21, 1, 3, C.ink); rect(c, 50, 20, 4, 1, C.ink);
  if (u > 0.55) {
    const v = clamp01((u - 0.55) / 0.2);
    for (let x = 0; x < Math.round(v * 8); x++) px(c, 35 + x, 20, C.grayD);
    if (u > 0.75 && Math.floor(t * 6) % 2 === 0) { seg(c, 38, 15, 42, 19, C.red); seg(c, 42, 15, 38, 19, C.red); seg(c, 38, 16, 42, 20, C.red); seg(c, 42, 16, 38, 20, C.red); }
  }
};

/** Spending waits for a human: sand runs through the time-lock, then the lock opens. */
const wait: PixelScene = (c, t) => {
  const p = cyc(t, 8);
  const run = clamp01(p / 0.85);
  const cx = 20;
  for (let y = 5; y <= 19; y++) {
    const half = Math.round(8 * (1 - (y - 5) / 15));
    px(c, cx - half, y, C.ink); px(c, cx + half, y, C.ink);
  }
  for (let y = 21; y <= 35; y++) {
    const half = Math.round(8 * ((y - 21) / 14));
    px(c, cx - half, y, C.ink); px(c, cx + half, y, C.ink);
  }
  rect(c, 10, 3, 21, 2, C.ink); rect(c, 10, 36, 21, 2, C.ink);
  const topLevel = Math.round((1 - run) * 11);
  for (let y = 19; y > 19 - topLevel; y--) { const half = Math.round(8 * (1 - (y - 5) / 15)) - 1; rect(c, cx - half, y, half * 2 + 1, 1, C.gold); }
  const botLevel = Math.round(run * 12);
  for (let y = 35; y > 35 - botLevel; y--) { const half = Math.round(8 * ((y - 21) / 14)) - 1; rect(c, cx - half, y, half * 2 + 1, 1, C.gold); }
  if (run < 1) for (let y = 19; y < 35 - botLevel; y += 2) px(c, cx, y + (Math.floor(t * 8) % 2), C.gold);
  const open = p > 0.88;
  frame(c, 41, 22, 16, 13, open ? C.mint : C.gold, open ? C.mintD : C.ink);
  const lift = open ? 4 : 0;
  rect(c, 44, 14 - lift, 2, 9 + lift - 1, C.ink); rect(c, 52, 14 - lift, 2, 9 + lift - 1, C.ink); rect(c, 44, 13 - lift, 10, 2, C.ink);
  rect(c, 48, 27, 2, 4, C.ink);
  if (open) poly(c, [[46, 28], [48, 31], [53, 25]], 1, C.ink);
};

// ---- What a steer looks like -------------------------------------------------------------------------------------

/** Reentrancy: coins keep leaving the vault until it is empty. */
const reenter: PixelScene = (c, t) => {
  const u = cyc(t, 8);
  frame(c, 4, 6, 24, 28, C.paper);
  disc(c, 16, 20, 7, C.lilac); disc(c, 16, 20, 2, C.lilacD);
  rect(c, 15, 12, 2, 16, C.lilacD);
  const out = Math.min(5, Math.floor(u * 8 / 1.2));
  for (let i = 0; i < 5 - out; i++) coin(c, 9 + i * 3, 30);
  for (let i = 0; i < 5; i++) {
    const start = i * 1.2 / 8;
    const v = (u - start) / 0.18;
    if (v > 0 && v < 1) coin(c, 28 + ease(v) * 22, 24 - Math.sin(v * Math.PI) * 9);
  }
  disc(c, 54, 30, 6, C.woodL, C.ink); rect(c, 52, 22, 5, 2, C.wood);
  for (let i = 0; i < out; i++) px(c, 51 + (i % 3) * 2, 28 + Math.floor(i / 3) * 2, C.gold);
  if (out >= 5) { disc(c, 16, 20, 6, C.mint, C.mintD); poly(c, [[12, 20], [15, 23], [21, 16]], 1, C.ink); }
};

/** A setter anyone can call: a stranger walks in, the lock lets go, the fee gauge jumps. */
const setter: PixelScene = (c, t) => {
  const u = cyc(t, 6);
  const open = u > 0.45;
  const x = -4 + ease(clamp01(u / 0.4)) * 26 + (open ? clamp01((u - 0.5) / 0.3) * 14 : 0);
  if (x < 36) person(c, x, 32, C.rose, Math.floor(t * 5));
  frame(c, 24, 6, 16, 28, C.woodL);
  if (open) { rect(c, 25, 7, 14, 26, C.ink); rect(c, 25, 7, 3, 26, C.wood); } else { rect(c, 25, 7, 14, 26, C.wood); disc(c, 36, 20, 1, C.gold); }
  frame(c, 28, 3, 8, 6, open ? C.rose : C.gold); if (!open) { rect(c, 30, 1, 1, 3, C.ink); rect(c, 33, 1, 1, 3, C.ink); rect(c, 30, 0, 4, 1, C.ink); }
  frame(c, 46, 10, 14, 5, C.paper);
  const fee = open ? clamp01((u - 0.5) / 0.25) : 0.15;
  rect(c, 47, 11, Math.round(12 * fee), 3, open ? C.red : C.mintD);
  if (open && Math.floor(t * 4) % 2 === 0) { rect(c, 52, 19, 2, 6, C.red); rect(c, 52, 27, 2, 2, C.red); }
};

/** An unchecked call: the payment bounces off, the balance drops anyway. */
const unchecked: PixelScene = (c, t) => {
  const u = cyc(t, 6);
  frame(c, 3, 8, 18, 24, C.sky);
  const left = u > 0.5 ? 2 : 4;
  for (let i = 0; i < left; i++) coin(c, 8 + (i % 2) * 6, 27 - Math.floor(i / 2) * 5);
  frame(c, 43, 8, 18, 24, C.rose);
  rect(c, 33, 6, 3, 28, C.ink); rect(c, 34, 7, 1, 26, C.red);
  const v = clamp01(u / 0.35);
  if (u < 0.35) coin(c, 22 + ease(v) * 10, 20);
  else if (u < 0.6) coin(c, 32 - clamp01((u - 0.35) / 0.25) * 8, 20 - Math.sin(clamp01((u - 0.35) / 0.25) * Math.PI) * 5);
  if (u > 0.32 && u < 0.8 && Math.floor(t * 8) % 2 === 0) { seg(c, 49, 15, 55, 25, C.red); seg(c, 55, 15, 49, 25, C.red); seg(c, 50, 15, 56, 25, C.red); seg(c, 56, 15, 50, 25, C.red); }
  if (u > 0.55) { const f = clamp01((u - 0.55) / 0.3); coin(c, 11, 28 + ease(f) * 8); }
};

/** Rounding: a sliver of the coin falls off and piles up. */
const rounding: PixelScene = (c, t) => {
  const tilt = Math.round(Math.sin(t * 0.9) * 1.5);
  rect(c, 31, 12, 2, 22, C.ink); rect(c, 22, 34, 18, 2, C.ink); disc(c, 32, 12, 2, C.gold);
  seg(c, 10, 14 - tilt, 54, 14 + tilt, C.ink); seg(c, 10, 15 - tilt, 54, 15 + tilt, C.ink);
  seg(c, 10, 15 - tilt, 6, 24 - tilt, C.grayD); seg(c, 10, 15 - tilt, 14, 24 - tilt, C.grayD);
  rect(c, 4, 24 - tilt, 12, 2, C.ink);
  disc(c, 10, 21 - tilt, 3, C.gold); px(c, 9, 20 - tilt, C.goldL);
  seg(c, 54, 14 + tilt, 50, 22 + tilt, C.grayD); seg(c, 54, 14 + tilt, 58, 22 + tilt, C.grayD);
  rect(c, 48, 22 + tilt, 12, 2, C.ink);
  disc(c, 54, 19 + tilt, 3, C.gold); c.clearRect(55, 17 + tilt, 3, 2); px(c, 54, 18 + tilt, C.goldL);
  const u = cyc(t, 2);
  px(c, 57, 18 + tilt + u * 18, C.gold);
  const lost = 1 + (Math.floor(t / 2) % 6);
  for (let i = 0; i < lost; i++) px(c, 50 + (i % 5) * 2, 33 - Math.floor(i / 5) * 2, C.gold);
  rect(c, 46, 34, 16, 1, C.ink);
};

/** A stale price: the chart goes flat while the clock keeps moving. */
const stale: PixelScene = (c, t) => {
  disc(c, 15, 20, 11, C.paper);
  for (let i = 0; i < 12; i++) { const a = (i / 12) * Math.PI * 2; px(c, 15 + Math.cos(a) * 9, 20 + Math.sin(a) * 9, C.grayD); }
  const m = t * 3, h = t * 0.25;
  seg(c, 15, 20, 15 + Math.sin(m) * 8, 20 - Math.cos(m) * 8, C.ink);
  seg(c, 15, 20, 15 + Math.sin(h) * 5, 20 - Math.cos(h) * 5, C.red);
  frame(c, 30, 7, 31, 26, C.paper);
  const pts: [number, number][] = [];
  for (let x = 32; x <= 46; x++) pts.push([x, 20 + Math.sin(x * 0.55 + t * 2) * 5]);
  poly(c, pts, 1, C.mintD);
  for (let x = 47; x <= 59; x += 2) { px(c, x, 20, C.red); px(c, x + 1, 20, C.red); }
  rect(c, 46, 9, 1, 22, C.gray);
  if (Math.floor(t * 3) % 2 === 0) { rect(c, 53, 10, 2, 6, C.red); rect(c, 53, 18, 2, 2, C.red); }
};

/** A loop that can't finish: the arrow circles while the gas gauge fills and runs out. */
const loop: PixelScene = (c, t) => {
  const u = cyc(t, 7);
  const gas = clamp01(u / 0.8);
  const out = gas >= 1;
  const spin = t * 3;
  for (let i = 0; i < 60; i++) {
    const a = (i / 60) * Math.PI * 2;
    const near = ((spin - a) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
    px(c, 21 + Math.cos(a) * 12, 20 + Math.sin(a) * 12, near < 1.4 ? (out ? C.red : C.mintD) : C.gray);
  }
  const ax = 21 + Math.cos(spin) * 12, ay = 20 + Math.sin(spin) * 12;
  disc(c, Math.round(ax), Math.round(ay), 2, out ? C.red : C.gold);
  rect(c, 19, 18, 5, 5, C.paper);
  for (let i = 0; i < Math.floor(gas * 6); i++) px(c, 19 + (i % 3) * 2, 18 + Math.floor(i / 3) * 2, C.ink);
  frame(c, 40, 14, 20, 8, C.paper);
  rect(c, 41, 15, Math.round(18 * gas), 6, out ? C.red : C.gold);
  frame(c, 40, 26, 20, 8, out ? C.rose : C.paper);
  if (out && Math.floor(t * 4) % 2 === 0) { seg(c, 46, 28, 54, 32, C.red); seg(c, 54, 28, 46, 32, C.red); }
};

// ---- How a job runs / who it is for ------------------------------------------------------------------------------

/** Post: the reward drops into the escrow chest and it locks. */
const post: PixelScene = (c, t) => {
  const u = cyc(t, 5);
  frame(c, 5, 5, 20, 28, C.paper);
  rect(c, 19, 5, 6, 6, C.gray); rect(c, 19, 5, 1, 6, C.ink);
  [0, 1, 2, 3].forEach((i) => rect(c, 9, 13 + i * 4, 12 - (i % 2) * 3, 2, C.gray));
  if (u < 0.5) coin(c, 40, 2 + ease(clamp01(u / 0.5)) * 21);
  chest(c, 31, 26, 26, 11, u < 0.5 ? 1 : 1 - clamp01((u - 0.5) / 0.15));
  if (u > 0.7) { frame(c, 41, 28, 6, 5, C.gold); }
  if (u > 0.55 && u < 0.7) for (let i = 0; i < 3; i++) px(c, 38 + i * 4, 24 - ((u - 0.55) * 30 | 0), C.goldL);
};

/** Register: an ID card is stamped certified and its score climbs. */
const register: PixelScene = (c, t) => {
  const u = cyc(t, 6);
  frame(c, 5, 10, 32, 22, C.paper);
  disc(c, 14, 20, 4, C.skin);
  rect(c, 21, 15, 12, 2, C.ink); rect(c, 21, 20, 9, 2, C.gray); rect(c, 21, 25, 11, 2, C.gray);
  const down = u > 0.3 && u < 0.48 ? ease((u - 0.3) / 0.18) : u >= 0.48 ? 1 : 0;
  const y = 2 + Math.round(down * 12) - (u >= 0.48 && u < 0.58 ? 0 : 0);
  if (u < 0.58) { frame(c, 22, y, 10, 7, C.peach); rect(c, 26, y - 5, 2, 5, C.wood); rect(c, 24, y - 7, 6, 2, C.peachD); }
  if (u >= 0.48) { disc(c, 27, 24, 5, C.mint, C.mintD); poly(c, [[24, 24], [26, 26], [30, 21]], 1, C.ink); }
  for (let i = 0; i < 3; i++) {
    const on = u > 0.62 + i * 0.1;
    const x = 44 + i * 6, yy = 18;
    const col = on ? C.gold : C.gray;
    rect(c, x + 1, yy, 1, 5, col); rect(c, x - 1, yy + 2, 5, 1, col); px(c, x, yy + 1, col); px(c, x + 2, yy + 3, col);
    if (on) px(c, x + 1, yy - 1, C.goldL);
  }
};

/** Steer: a signed hint flies from the steerer to the agent, which starts testing. */
const steer: PixelScene = (c, t) => {
  const u = cyc(t, 6);
  person(c, 9, 33, C.mintD, Math.floor(t * 4));
  frame(c, 4, 4, 22, 11, C.paper);
  rect(c, 6, 7, 14, 2, C.ink); rect(c, 6, 11, 9, 2, C.gray);
  rect(c, 9, 15, 3, 3, C.paper); px(c, 9, 15, C.ink); px(c, 9, 16, C.ink);
  if (u > 0.2 && u < 0.55) { const v = (u - 0.2) / 0.35; frame(c, 26 + Math.round(ease(v) * 16), 9 + Math.round(Math.sin(v * Math.PI) * -3), 6, 5, C.gold); }
  const ok = u > 0.55;
  frame(c, 44, 8, 14, 12, C.lilac);
  const blinkOff = Math.floor(t * 3) % 6 === 0;
  rect(c, 47, 12, 3, blinkOff ? 1 : 3, ok ? C.mintD : C.ink); rect(c, 53, 12, 3, blinkOff ? 1 : 3, ok ? C.mintD : C.ink);
  rect(c, 50, 4, 2, 4, C.ink); px(c, 50, 3, C.red);
  frame(c, 46, 21, 10, 9, C.sky);
  const g = Math.floor(t * 6) % 2 === 0;
  if (g) { rect(c, 50, 24, 2, 4, C.ink); rect(c, 48, 25, 6, 2, C.ink); } else { seg(c, 48, 24, 54, 28, C.ink); seg(c, 54, 24, 48, 28, C.ink); }
  rect(c, 44, 31, 14, 2, C.ink);
  if (ok) poly(c, [[47, 35], [50, 38], [56, 33]], 1, C.mintD);
};

/** Prove: the test passes, then the reward splits four ways. */
const prove: PixelScene = (c, t) => {
  const u = cyc(t, 7);
  frame(c, 4, 5, 30, 14, C.paper);
  rect(c, 5, 6, 28, 3, C.mint);
  const k = clamp01(u / 0.3);
  poly(c, [[10, 14], [13, 17], [20, 10]], k, C.mintD);
  rect(c, 24, 12, 7, 2, C.gray);
  const grow = ease(clamp01((u - 0.35) / 0.4));
  const bars: [number, string][] = [[3, C.sky], [9, C.mint], [2, C.goldL], [16, C.peach]];
  bars.forEach(([h, col], i) => {
    const hh = Math.round(h * grow);
    if (hh > 0) frame(c, 5 + i * 8, 36 - hh - 1, 7, hh + 1, col);
  });
  rect(c, 3, 37, 38, 1, C.ink);
  if (u > 0.8) for (let i = 0; i < 4; i++) px(c, 8 + i * 8, 20 + (i % 2), C.gold);
  if (u > 0.35) coin(c, 52, 24 - Math.round(Math.sin(t * 4) * 1));
  if (u > 0.5) coin(c, 56, 30);
};

// ---- Fleet agents ------------------------------------------------------------------------------------------------

export const PIXEL_SCENES = { proof, roles, sign, wait, reenter, setter, unchecked, rounding, stale, loop, post, register, steer, prove } satisfies Record<string, PixelScene>;
export type PixelSceneName = keyof typeof PIXEL_SCENES;

/** A small robot avatar for a fleet agent: it blinks and bobs; a retired one lies still and grey. */
export function drawAgent(c: P, t: number, tone: [string, string], retired: boolean) {
  c.clearRect(0, 0, 16, 16);
  const bob = retired ? 0 : Math.round(Math.sin(t * 3) * 0.6);
  const body = retired ? "#c9c5b6" : tone[0], face = retired ? "#e6e1d2" : tone[1];
  rect(c, 7, 0 + bob, 2, 2, C.ink); px(c, 7, 0 + bob, retired ? C.grayD : C.red);
  frame(c, 3, 2 + bob, 10, 7, face);
  const blink = !retired && Math.floor(t * 2.2) % 7 === 0;
  if (retired) { px(c, 5, 5 + bob, C.ink); px(c, 6, 6 + bob, C.ink); px(c, 6, 5 + bob, C.ink); px(c, 5, 6 + bob, C.ink); px(c, 9, 5 + bob, C.ink); px(c, 10, 6 + bob, C.ink); px(c, 10, 5 + bob, C.ink); px(c, 9, 6 + bob, C.ink); }
  else { rect(c, 5, 5 + bob, 2, blink ? 1 : 2, C.ink); rect(c, 9, 5 + bob, 2, blink ? 1 : 2, C.ink); }
  frame(c, 4, 10 + bob, 8, 5, body);
  rect(c, 2, 11 + bob, 2, 3, C.ink); rect(c, 12, 11 + bob, 2, 3, C.ink);
}
