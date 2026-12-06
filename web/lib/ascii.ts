/**
 * A tiny character-grid toolkit for the animated ASCII scenes. A scene draws characters (and a colour index per
 * character) into a Grid for a given time `t` in seconds; components/AsciiArt.tsx paints the grid on a canvas.
 */
import { threshold } from "./dither";

/** Ink first; the rest are muted accents that stay readable on the pastel card fills. */
export const PALETTE = ["#26262b", "#2a6a4f", "#85610c", "#b0402c", "#8b897c", "#2d5f8f", "#5b4aa5"] as const;
export const INK = 0, GREEN = 1, AMBER = 2, RED = 3, MUTED = 4, BLUE = 5, PURPLE = 6;

export type Grid = { w: number; h: number; ch: string[]; col: Uint8Array };

export const grid = (w: number, h: number): Grid => ({ w, h, ch: new Array<string>(w * h).fill(" "), col: new Uint8Array(w * h) });

export function reset(g: Grid) {
  g.ch.fill(" ");
  g.col.fill(0);
}

/** Write `s` at (x, y); spaces are transparent. */
export function put(g: Grid, x: number, y: number, s: string, col = INK) {
  x = Math.round(x);
  y = Math.round(y);
  if (y < 0 || y >= g.h) return;
  for (let i = 0; i < s.length; i++) {
    const cx = x + i;
    const c = s[i]!;
    if (cx < 0 || cx >= g.w || c === " ") continue;
    g.ch[y * g.w + cx] = c;
    g.col[y * g.w + cx] = col;
  }
}

/** Several lines, top to bottom. */
export function lines(g: Grid, x: number, y: number, rows: string[], col = INK) {
  rows.forEach((r, i) => put(g, x, y + i, r, col));
}

/** Blank a rectangle (so a box can sit on top of the background dither). */
export function blank(g: Grid, x: number, y: number, w: number, h: number) {
  for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) {
    if (i < 0 || j < 0 || i >= g.w || j >= g.h) continue;
    g.ch[j * g.w + i] = " ";
  }
}

/** A box outline with + corners; `fill` blanks its inside first. */
export function box(g: Grid, x: number, y: number, w: number, h: number, col = INK, fill = true) {
  if (fill) blank(g, x, y, w, h);
  put(g, x, y, "+" + "-".repeat(Math.max(0, w - 2)) + "+", col);
  put(g, x, y + h - 1, "+" + "-".repeat(Math.max(0, w - 2)) + "+", col);
  for (let j = 1; j < h - 1; j++) { put(g, x, y + j, "|", col); put(g, x + w - 1, y + j, "|", col); }
}

export function hline(g: Grid, x: number, y: number, len: number, ch = "-", col = INK) {
  put(g, x, y, ch.repeat(Math.max(0, len)), col);
}

export function vline(g: Grid, x: number, y: number, len: number, ch = "|", col = INK) {
  for (let j = 0; j < len; j++) put(g, x, y + j, ch, col);
}

export const centerX = (g: Grid, s: string) => Math.floor((g.w - s.length) / 2);

/** The first `n` characters of `s` as if typed at `speed` characters per second from time `from`. */
export const typed = (s: string, t: number, from = 0, speed = 22) => s.slice(0, Math.max(0, Math.floor((t - from) * speed)));

/** A cursor that blinks twice a second. */
export const blink = (t: number, on = "_", off = " ") => (Math.floor(t * 2) % 2 === 0 ? on : off);

/** A progress bar like [#####-----]. */
export const bar = (frac: number, width: number, on = "#", off = "-") => {
  const n = Math.round(Math.max(0, Math.min(1, frac)) * width);
  return on.repeat(n) + off.repeat(width - n);
};

/** A modulo that stays in 0..m-1 for negative n, for indexing into arrays by time. */
export const mod = (n: number, m: number) => ((n % m) + m) % m;

/** Position within a repeating cycle of `len` seconds, 0..len. */
export const cycle = (t: number, len: number) => ((t % len) + len) % len;

/** A background of sliding dither: sparse dots whose pattern drifts with time, like the pixel art around it. */
export function dust(g: Grid, t: number, density = 0.2) {
  for (let y = 0; y < g.h; y++) {
    for (let x = 0; x < g.w; x++) {
      const v = 0.5 + 0.5 * Math.sin(x * 0.27 + t * 0.7) * Math.cos(y * 0.5 - t * 0.45);
      if (v * density * 2 > threshold(x, y) + 0.12) { g.ch[y * g.w + x] = v > 0.8 ? ":" : "."; g.col[y * g.w + x] = MUTED; }
    }
  }
}
