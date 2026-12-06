/**
 * An isometric pixel-art guild castle. A small voxel scene is projected 2:1 and painted back to front into a low
 * resolution buffer; each cube face is shaded by ordered (Bayer) dithering between two flat pastel colours, then
 * outlined. Flags, torches, clouds, sparkles and walking knights are drawn over it every frame. No gradients.
 */
import { threshold } from "./dither";

export const CW = 160;
export const CH = 150;
const OX = 80, OY = 64, TZ = 4, N = 19, Z0 = -3, ZL = 23;

type RGB = [number, number, number];
const hex = (s: string): RGB => [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
const INK = hex("#26262b");

const GRASS = 1, STONE = 2, WALL = 3, KEEP = 4, ROOF = 5, GOLD = 6, WOOD = 7, WINDOW = 8, TOWER = 9, PEACH = 10, WATER = 11, LEAF = 12, DIRT = 13;
const MAT: Record<number, { light: RGB; dark: RGB }> = {
  [GRASS]: { light: hex("#cfeedd"), dark: hex("#93cfae") },
  [STONE]: { light: hex("#f1ede2"), dark: hex("#bdb6a2") },
  [WALL]: { light: hex("#fbf7ee"), dark: hex("#c9c2ae") },
  [KEEP]: { light: hex("#e2d9f8"), dark: hex("#a99be0") },
  [ROOF]: { light: hex("#f9d6e2"), dark: hex("#e096b3") },
  [GOLD]: { light: hex("#fbf0bd"), dark: hex("#dfc35e") },
  [WOOD]: { light: hex("#e6c9aa"), dark: hex("#b08c66") },
  [WINDOW]: { light: hex("#47474f"), dark: hex("#26262b") },
  [TOWER]: { light: hex("#d3e6fb"), dark: hex("#8fb5e0") },
  [PEACH]: { light: hex("#ffdcc9"), dark: hex("#eba583") },
  [WATER]: { light: hex("#c5def7"), dark: hex("#86b3e3") },
  [LEAF]: { light: hex("#b9e3cb"), dark: hex("#6fb28f") },
  [DIRT]: { light: hex("#ecd6c4"), dark: hex("#c4a086") },
};

const vIndex = (x: number, y: number, z: number) => ((z - Z0) * N + y) * N + x;

function build(): Uint8Array {
  const v = new Uint8Array(N * N * ZL);
  const set = (x: number, y: number, z: number, m: number) => {
    if (x < 0 || y < 0 || x >= N || y >= N || z < Z0 || z >= Z0 + ZL) return;
    v[vIndex(x, y, z)] = m;
  };
  for (let x = 0; x < N; x++) for (let y = 0; y < N; y++) {
    if (x === N - 1 || y === N - 1) { set(x, y, -2, DIRT); set(x, y, -1, DIRT); }
    set(x, y, 0, GRASS);
  }
  for (let x = 2; x <= 14; x++) for (let y = 2; y <= 14; y++) if (x === 2 || x === 14 || y === 2 || y === 14) set(x, y, 0, WATER);
  for (let x = 4; x <= 12; x++) for (let y = 4; y <= 12; y++) set(x, y, 0, STONE);
  for (let x = 7; x <= 9; x++) { set(x, 14, 0, STONE); for (let y = 15; y < N; y++) set(x, y, 0, STONE); }
  // curtain wall: lower on the two sides that face the viewer so the courtyard stays visible
  for (let x = 3; x <= 13; x++) for (let y = 3; y <= 13; y++) {
    if (!(x === 3 || x === 13 || y === 3 || y === 13)) continue;
    const h = x === 13 || y === 13 ? 4 : 6;
    for (let z = 1; z <= h; z++) set(x, y, z, WALL);
    if ((x + y) % 2 === 0) set(x, y, h + 1, WALL);
  }
  for (let x = 7; x <= 9; x++) for (let z = 1; z <= 2; z++) set(x, 13, z, WOOD);
  set(8, 13, 2, GOLD);
  // corner towers with pointed roofs and windows
  for (const [cx, cy] of [[4, 4], [12, 4], [4, 12], [12, 12]] as const) {
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (let z = 1; z <= 10; z++) set(cx + dx, cy + dy, z, TOWER);
      set(cx + dx, cy + dy, 11, ROOF);
    }
    set(cx, cy, 12, ROOF);
    set(cx, cy + 1, 7, WINDOW);
    set(cx + 1, cy, 7, WINDOW);
  }
  // the keep, its banners and windows, and the central tower
  for (let x = 6; x <= 10; x++) for (let y = 6; y <= 10; y++) {
    for (let z = 1; z <= 10; z++) set(x, y, z, KEEP);
    if (x === 6 || x === 10 || y === 6 || y === 10) if ((x + y) % 2 === 0) set(x, y, 11, KEEP);
  }
  for (const x of [7, 9]) set(x, 10, 6, WINDOW);
  for (const y of [7, 9]) set(10, y, 6, WINDOW);
  set(8, 10, 7, PEACH); set(8, 10, 8, GOLD);
  set(10, 8, 7, PEACH); set(10, 8, 8, GOLD);
  for (let x = 7; x <= 9; x++) for (let y = 7; y <= 9; y++) {
    for (let z = 11; z <= 15; z++) set(x, y, z, KEEP);
    set(x, y, 16, ROOF);
  }
  set(8, 9, 13, WINDOW); set(9, 8, 13, WINDOW);
  set(8, 8, 17, ROOF); set(8, 8, 18, GOLD);
  // a few small trees at the edges, clear of the gate, and the escrow chest by the path
  for (const [tx, ty] of [[16, 5], [17, 9], [1, 6], [1, 11], [15, 17], [3, 16]] as const) {
    set(tx, ty, 1, WOOD);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) set(tx + dx, ty + dy, 2, LEAF);
    set(tx, ty, 3, LEAF);
  }
  set(11, 16, 1, WOOD); set(11, 16, 2, GOLD);
  return v;
}

// pixel offsets of one cube's three faces (a 2:1 diamond top, then the two sides TZ pixels tall)
const TOP: [number, number][] = [], LEFT: [number, number][] = [], RIGHT: [number, number][] = [];
for (let dy = 0; dy < 4; dy++) for (let dx = -4; dx < 4; dx++) {
  if (Math.abs(dx + 0.5) / 4 + Math.abs(dy + 0.5 - 2) / 2 <= 1) TOP.push([dx, dy]);
}
for (let dx = -4; dx < 0; dx++) {
  const top = 2 + (dx + 0.5 + 4) * 0.5;
  for (let dy = 0; dy < 4 + TZ; dy++) if (dy + 0.5 >= top && dy + 0.5 < top + TZ) LEFT.push([dx, dy]);
}
for (let dx = 0; dx < 4; dx++) {
  const top = 4 - (dx + 0.5) * 0.5;
  for (let dy = 0; dy < 4 + TZ; dy++) if (dy + 0.5 >= top && dy + 0.5 < top + TZ) RIGHT.push([dx, dy]);
}

export type Castle = { canvas: HTMLCanvasElement; water: [number, number][]; grass: [number, number][] };

/** Paint the still castle once into an off-screen canvas. */
export function buildCastle(): Castle | null {
  const canvas = document.createElement("canvas");
  canvas.width = CW; canvas.height = CH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const img = ctx.createImageData(CW, CH);
  const d = img.data;
  const matAt = new Uint8Array(CW * CH);
  const water: [number, number][] = [], grass: [number, number][] = [];
  const px = (x: number, y: number, c: RGB) => {
    if (x < 0 || y < 0 || x >= CW || y >= CH) return;
    const i = (y * CW + x) * 4;
    d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2]; d[i + 3] = 255;
    matAt[y * CW + x] = curMat;
  };
  let curMat = 0;
  const v = build();
  for (let z = Z0; z < Z0 + ZL; z++) for (let x = 0; x < N; x++) for (let y = 0; y < N; y++) {
    const m = v[vIndex(x, y, z)]!;
    if (!m) continue;
    const mat = MAT[m]!;
    curMat = m;
    const cx = OX + (x - y) * 4, cy = OY + (x + y) * 2 - z * TZ;
    const face = (set: [number, number][], level: number) => {
      for (const [dx, dy] of set) {
        const sx = cx + dx, sy = cy + dy;
        px(sx, sy, m === WINDOW ? mat.dark : level > threshold(sx, sy) ? mat.dark : mat.light);
      }
    };
    face(TOP, m === WATER ? 0.14 : 0);
    face(LEFT, 0.4);
    face(RIGHT, 0.74);
    if (m === WATER) for (const [dx, dy] of TOP) { const sx = cx + dx, sy = cy + dy; if ((sx * 7 + sy * 13) % 9 === 0) water.push([sx, sy]); }
    if (m === GRASS) for (const [dx, dy] of TOP) { const sx = cx + dx, sy = cy + dy; if ((sx * 11 + sy * 5) % 31 === 0) grass.push([sx, sy]); }
  }
  // outline where two different materials meet (wall against tower, keep against roof), then the silhouette
  const edge = (x: number, y: number) => {
    const a = matAt[y * CW + x]!;
    const r = x + 1 < CW ? matAt[y * CW + x + 1]! : 0;
    const b = y + 1 < CH ? matAt[(y + 1) * CW + x]! : 0;
    return a !== 0 && ((r !== 0 && r !== a && a !== GRASS && a !== STONE && a !== WATER && r !== GRASS && r !== STONE && r !== WATER) || (b !== 0 && b !== a && a !== GRASS && a !== STONE && a !== WATER && b !== GRASS && b !== STONE && b !== WATER));
  };
  for (let y = 0; y < CH; y++) for (let x = 0; x < CW; x++) {
    if (edge(x, y)) { const i = (y * CW + x) * 4; d[i] = INK[0]; d[i + 1] = INK[1]; d[i + 2] = INK[2]; }
  }
  const out = new Uint8ClampedArray(d);
  for (let y = 0; y < CH; y++) for (let x = 0; x < CW; x++) {
    if (d[(y * CW + x) * 4 + 3]) continue;
    const near = (dx: number, dy: number) => { const nx = x + dx, ny = y + dy; return nx >= 0 && ny >= 0 && nx < CW && ny < CH && d[(ny * CW + nx) * 4 + 3] > 0; };
    if (near(1, 0) || near(-1, 0) || near(0, 1) || near(0, -1)) {
      const i = (y * CW + x) * 4;
      out[i] = INK[0]; out[i + 1] = INK[1]; out[i + 2] = INK[2]; out[i + 3] = 255;
    }
  }
  img.data.set(out);
  ctx.putImageData(img, 0, 0);
  return { canvas, water, grass };
}

/** The screen position of the middle of the top face of the voxel at (x, y, z). */
const pt = (x: number, y: number, z: number): [number, number] => [Math.round(OX + (x - y) * 4), Math.round(OY + (x + y) * 2 - z * TZ + 2)];

const KNIGHT_A = [" hh ", "hHHh", " ss ", "tTTt", "tTTt", " ll ", "l  l"];
const KNIGHT_B = [" hh ", "hHHh", " ss ", "tTTt", "tTTt", " ll ", " ll "];
const TABARDS: [string, string][] = [["#e096b3", "#f9d6e2"], ["#6fb28f", "#b9e3cb"], ["#a99be0", "#e2d9f8"], ["#dfc35e", "#fbf0bd"]];

function sprite(ctx: CanvasRenderingContext2D, rows: string[], x: number, y: number, tabard: [string, string]) {
  const colors: Record<string, string> = { h: "#5c5b66", H: "#8b8a96", s: "#f3d3b8", t: tabard[0], T: tabard[1], l: "#26262b" };
  rows.forEach((row, j) => {
    for (let i = 0; i < row.length; i++) {
      const c = colors[row[i]!];
      if (!c) continue;
      ctx.fillStyle = c;
      ctx.fillRect(x + i, y + j, 1, 1);
    }
  });
}

function flag(ctx: CanvasRenderingContext2D, x: number, y: number, t: number, phase: number, color: string, tall = 7) {
  ctx.fillStyle = "#26262b";
  ctx.fillRect(x, y - tall, 1, tall);
  ctx.fillStyle = color;
  for (let i = 0; i < 5; i++) {
    const off = Math.round(Math.sin(t * 5 + i * 0.9 + phase) * 0.9);
    ctx.fillRect(x + 1 + i, y - tall + off, 1, 3);
  }
}

function cloud(ctx: CanvasRenderingContext2D, x: number, y: number) {
  const rows: [number, number][] = [[3, 6], [1, 10], [0, 12]];
  ctx.fillStyle = "#d3e6fb";
  rows.forEach(([ox, w], j) => ctx.fillRect(x + ox, y + j, w, 1));
  ctx.fillStyle = "#a9c8ec";
  for (let i = 0; i < 12; i += 2) ctx.fillRect(x + i, y + 3, 1, 1);
}

/** Draw one animated frame: sky, castle, then everything that moves. */
export function drawCastle(ctx: CanvasRenderingContext2D, c: Castle, t: number) {
  ctx.clearRect(0, 0, CW, CH);
  const speeds = [2.6, 1.7, 3.2];
  [[6, 0], [24, 60], [12, 110]].forEach(([y, off], i) => cloud(ctx, ((t * speeds[i]! + off!) % (CW + 36)) - 24, y!));
  ctx.drawImage(c.canvas, 0, 0);

  const step = Math.floor(t * 2.5);
  ctx.fillStyle = "#ffffff";
  c.water.forEach(([x, y], i) => { if ((i * 7 + step) % 6 === 0) ctx.fillRect(x, y, 1, 1); });
  ctx.fillStyle = "#fbf0bd";
  c.grass.forEach(([x, y], i) => { if ((i * 5 + step) % 5 === 0) ctx.fillRect(x, y, 1, 1); });

  // torches either side of the gate
  for (const [tx, ty] of [pt(6, 13, 4), pt(10, 13, 4)] as const) {
    ctx.fillStyle = "#26262b";
    ctx.fillRect(tx, ty - 3, 1, 3);
    ctx.fillStyle = Math.floor(t * 8) % 2 ? "#ffdcc9" : "#fbf0bd";
    ctx.fillRect(tx - 1, ty - 5, 3, 2);
    ctx.fillStyle = "#e096b3";
    ctx.fillRect(tx, ty - 6 + (Math.floor(t * 6) % 2), 1, 1);
  }

  // flags: the four towers and the keep
  const tops: [[number, number], string][] = [
    [pt(4, 4, 12), "#fbf0bd"], [pt(12, 4, 12), "#b9e3cb"], [pt(4, 12, 12), "#d3e6fb"], [pt(12, 12, 12), "#f9d6e2"],
  ];
  tops.forEach(([[x, y], col], i) => flag(ctx, x, y, t, i * 1.3, col, 6));
  const [kx, ky] = pt(8, 8, 18);
  flag(ctx, kx, ky, t, 0.4, "#ffdcc9", 9);

  // sparkles rising from the keep: proven steers
  for (let i = 0; i < 7; i++) {
    const ph = (t * 0.45 + i / 7) % 1;
    const sx = Math.round(kx + Math.sin(i * 2.1 + t * 0.8) * (3 + ph * 6));
    const sy = Math.round(ky - 10 - ph * 30);
    if (((sx + sy) & 1) === 0 && ph > 0.7) continue; // fade out by thinning the dither
    ctx.fillStyle = i % 2 ? "#b9e3cb" : "#fbf0bd";
    ctx.fillRect(sx, sy, 1, 1);
    if (ph < 0.3) ctx.fillRect(sx + 1, sy, 1, 1);
  }

  // knights walking up the path to the gate
  for (let i = 0; i < 3; i++) {
    const s = (t * 0.1 + i / 3) % 1;
    if (s > 0.9) continue;
    const y = 18.6 - s * 4.8;
    const [fx, fy] = [Math.round(OX + (8 - y) * 4), Math.round(OY + (8 + y) * 2 + 2)];
    sprite(ctx, Math.floor(t * 4 + i) % 2 ? KNIGHT_A : KNIGHT_B, fx - 2, fy - 7, TABARDS[i % TABARDS.length]!);
  }
}
