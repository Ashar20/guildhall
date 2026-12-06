"use client";
import { useEffect, useRef } from "react";
import { PALETTE, grid, reset } from "../lib/ascii";
import { SCENES, type SceneName } from "../lib/ascii-scenes";

/** Cell shape: a monospace character is about 0.6 em wide and 1.2 em tall. */
const CELL_W = 0.6;
const CELL_H = 1.2;

/**
 * An animated ASCII scene on a canvas, in the style of a character field: it only runs while on screen, slows to a
 * still frame for prefers-reduced-motion, and the characters near the pointer light up. Decorative (aria-hidden).
 */
export function AsciiArt({ name, tone = "sky", cols = 56, rows = 19 }: { name: SceneName; tone?: string; cols?: number; rows?: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext?.("2d");
    if (!el || !ctx) return;
    const draw = SCENES[name];
    const g = grid(cols, rows);
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    let W = 0, H = 0, raf = 0, last = -1, visible = true, running = false;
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
      draw(g, t);
      ctx.clearRect(0, 0, W, H);
      const cw = W / cols, ch = H / rows;
      const px = Math.min(ch * 0.9, cw / CELL_W);
      const family = getComputedStyle(el).fontFamily;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const near = Math.max(40, cw * 5);
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          const c = g.ch[y * cols + x]!;
          if (c === " ") continue;
          const cx = (x + 0.5) * cw, cy = (y + 0.5) * ch;
          const lit = pointer !== null && Math.hypot(pointer.x - cx, pointer.y - cy) < near;
          ctx.font = `${lit ? 500 : 400} ${px}px ${family}`;
          ctx.fillStyle = lit ? PALETTE[1] : PALETTE[g.col[y * cols + x]!] ?? PALETTE[0];
          ctx.fillText(c, cx, cy);
        }
      }
    };

    const loop = (now: number) => {
      raf = 0;
      if (!visible) { running = false; return; }
      if (now - last > 66) { last = now; paint(Math.max(0, now - start) / 1000); } // about 15 frames a second
      raf = requestAnimationFrame(loop);
    };
    const run = () => { if (!running && !reduced) { running = true; raf = requestAnimationFrame(loop); } };

    size();
    paint(reduced ? 6 : 0);
    document.fonts?.ready.then(() => paint(reduced ? 6 : Math.max(0, performance.now() - start) / 1000));
    run();

    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => { size(); paint(reduced ? 6 : Math.max(0, performance.now() - start) / 1000); }) : null;
    ro?.observe(el);
    const io = typeof IntersectionObserver === "function" ? new IntersectionObserver((es) => { visible = es[0]?.isIntersecting ?? true; if (visible) run(); }) : null;
    io?.observe(el);
    const move = (e: PointerEvent) => { const r = el.getBoundingClientRect(); pointer = { x: e.clientX - r.left, y: e.clientY - r.top }; if (reduced) paint(6); };
    const leave = () => { pointer = null; if (reduced) paint(6); };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerleave", leave);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect(); io?.disconnect();
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerleave", leave);
    };
  }, [name, cols, rows]);

  return (
    <div className="thumb" aria-hidden="true" style={{ background: `var(--${tone})`, aspectRatio: `${cols * CELL_W} / ${rows * CELL_H}` }}>
      <canvas ref={canvas} style={{ display: "block", width: "100%", height: "100%", fontFamily: "var(--font-mono)" }} />
    </div>
  );
}
