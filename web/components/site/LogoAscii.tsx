"use client";
import { useEffect, useRef } from "react";
import { GREEN, PALETTE, dust, grid, reset } from "../../lib/ascii";
import { threshold } from "../../lib/dither";

const COLS = 160;
const ROWS = 21;
const RAMP = " .:-=+*#%@";
/** A character is about 0.6 em wide and 1.2 em tall. */
const ASPECT = (COLS * 0.6) / (ROWS * 1.2);

/**
 * The logo (public/logo.png) as a living ASCII and dither picture. The image is sampled onto a character grid; a Bayer
 * pattern crawls through the letters, a bright band sweeps across them, dust drifts behind, and the characters near
 * the pointer light up. Runs only while visible; a still frame for prefers-reduced-motion. Decorative (aria-hidden).
 */
export function LogoAscii() {
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext?.("2d");
    if (!el || !ctx) return;
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const cover = new Float32Array(COLS * ROWS); // 0..1 ink per cell, filled once the logo has loaded
    const g = grid(COLS, ROWS);
    let W = 0, H = 0, raf = 0, last = -1, visible = true, running = false, ready = false, dead = false;
    let pointer: { x: number; y: number } | null = null;
    const start = performance.now();

    const size = () => {
      const r = el.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      W = r.width; H = r.height;
      el.width = Math.max(1, Math.round(W * dpr));
      el.height = Math.max(1, Math.round(H * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const paint = (t: number) => {
      reset(g);
      dust(g, t, 0.22);
      const sweep = ((t * 0.28) % 1.5 - 0.25) * (COLS + ROWS * 2);
      const shift = Math.floor(t * 5);
      if (ready) {
        for (let y = 0; y < ROWS; y++) {
          for (let x = 0; x < COLS; x++) {
            const v = cover[y * COLS + x]!;
            if (v < 0.12) continue;
            const crawl = v * (0.8 + 0.2 * (1 - threshold(x + shift, y + (shift >> 1))));
            const band = Math.abs(x + y * 2 - sweep) < 7;
            const i = Math.max(1, Math.min(RAMP.length - 1, Math.round(crawl * (RAMP.length - 1)) + (band ? 2 : 0)));
            g.ch[y * COLS + x] = RAMP[i]!;
            g.col[y * COLS + x] = band ? GREEN : 0;
          }
        }
      }
      ctx.clearRect(0, 0, W, H);
      const cw = W / COLS, ch = H / ROWS;
      const px = Math.min(ch * 0.9, cw / 0.6);
      const family = getComputedStyle(el).fontFamily;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const near = Math.max(50, cw * 7);
      for (let y = 0; y < ROWS; y++) {
        for (let x = 0; x < COLS; x++) {
          const c = g.ch[y * COLS + x]!;
          if (c === " ") continue;
          const cx = (x + 0.5) * cw, cy = (y + 0.5) * ch;
          const lit = pointer !== null && Math.hypot(pointer.x - cx, pointer.y - cy) < near;
          ctx.font = `${lit || g.col[y * COLS + x] === GREEN ? 500 : 400} ${px}px ${family}`;
          ctx.fillStyle = lit ? PALETTE[GREEN] : PALETTE[g.col[y * COLS + x]!] ?? PALETTE[0];
          ctx.fillText(c, cx, cy);
        }
      }
    };

    const now = () => Math.max(0, performance.now() - start) / 1000;
    const loop = (ts: number) => {
      raf = 0;
      if (!visible || dead) { running = false; return; }
      if (ts - last > 66) { last = ts; paint(now()); }
      raf = requestAnimationFrame(loop);
    };
    const run = () => { if (!running && !reduced && !dead) { running = true; raf = requestAnimationFrame(loop); } };

    // Sample the logo onto the grid: ink = how dark and how opaque each cell's area is.
    const img = new Image();
    img.onload = () => {
      if (dead) return;
      const off = document.createElement("canvas");
      off.width = COLS; off.height = ROWS;
      const o = off.getContext("2d");
      if (!o) return;
      o.imageSmoothingQuality = "high";
      o.drawImage(img, 0, 0, COLS, ROWS);
      const d = o.getImageData(0, 0, COLS, ROWS).data;
      for (let i = 0; i < COLS * ROWS; i++) {
        const a = d[i * 4 + 3]! / 255;
        const lum = (d[i * 4]! + d[i * 4 + 1]! + d[i * 4 + 2]!) / 765;
        cover[i] = a * (1 - lum);
      }
      ready = true;
      paint(reduced ? 3 : now());
    };
    img.src = "/logo.png";

    size();
    paint(reduced ? 3 : 0);
    document.fonts?.ready.then(() => { if (!dead) paint(reduced ? 3 : now()); });
    run();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => { size(); paint(reduced ? 3 : now()); }) : null;
    ro?.observe(el);
    const io = typeof IntersectionObserver === "function" ? new IntersectionObserver((es) => { visible = es[0]?.isIntersecting ?? true; if (visible) run(); }) : null;
    io?.observe(el);
    const move = (e: PointerEvent) => { const r = el.getBoundingClientRect(); pointer = { x: e.clientX - r.left, y: e.clientY - r.top }; if (reduced) paint(3); };
    const leave = () => { pointer = null; if (reduced) paint(3); };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerleave", leave);
    return () => {
      dead = true;
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect(); io?.disconnect();
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerleave", leave);
    };
  }, []);

  return (
    <div aria-hidden="true" style={{ aspectRatio: `${ASPECT}` }}>
      <canvas ref={canvas} style={{ display: "block", width: "100%", height: "100%", fontFamily: "var(--font-mono)" }} />
    </div>
  );
}
