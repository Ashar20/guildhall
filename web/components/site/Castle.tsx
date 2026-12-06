"use client";
import { useEffect, useRef } from "react";
import { CH, CW, buildCastle, drawCastle } from "../../lib/castle";

/**
 * The hero's isometric pixel-art guild castle (lib/castle.ts), drawn on a small canvas and scaled up without smoothing.
 * Animated only while visible; a still frame under prefers-reduced-motion.
 */
export function Castle() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current;
    const ctx = el?.getContext?.("2d");
    if (!el || !ctx) return;
    ctx.imageSmoothingEnabled = false;
    const castle = buildCastle();
    if (!castle) return;
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const start = performance.now();
    let raf = 0, last = -1, visible = true, running = false;
    const loop = (now: number) => {
      raf = 0;
      if (!visible) { running = false; return; }
      if (now - last > 80) { last = now; drawCastle(ctx, castle, Math.max(0, now - start) / 1000); } // about 12 frames a second: chunky, like the art
      raf = requestAnimationFrame(loop);
    };
    drawCastle(ctx, castle, reduced ? 4 : 0);
    if (!reduced) { running = true; raf = requestAnimationFrame(loop); }
    const io = typeof IntersectionObserver === "function" ? new IntersectionObserver((es) => {
      visible = es[0]?.isIntersecting ?? true;
      if (visible && !running && !reduced) { running = true; raf = requestAnimationFrame(loop); }
    }) : null;
    io?.observe(el);
    return () => { if (raf) cancelAnimationFrame(raf); io?.disconnect(); };
  }, []);
  return (
    <canvas
      ref={ref}
      width={CW}
      height={CH}
      role="img"
      aria-label="Animated pixel-art illustration: an isometric guild castle with a moat, flags and torches, and knights walking up the path to its gate."
      style={{ display: "block", width: "100%", height: "auto", imageRendering: "pixelated" }}
    />
  );
}
