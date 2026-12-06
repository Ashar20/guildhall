"use client";
import { useEffect, useRef } from "react";
import { PIXEL_SCENES, PH, PW, type PixelSceneName } from "../lib/pixel";

/**
 * An animated pixel-art scene (lib/pixel.ts) on a 64 x 40 canvas, scaled up without smoothing. Animates only while on
 * screen, about 12 frames a second; a still frame for prefers-reduced-motion. Decorative (aria-hidden).
 */
export function PixelArt({ name, tone = "sky" }: { name: PixelSceneName; tone?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current;
    const ctx = el?.getContext?.("2d");
    if (!el || !ctx) return;
    ctx.imageSmoothingEnabled = false;
    const scene = PIXEL_SCENES[name];
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const start = performance.now();
    let raf = 0, last = -1, visible = true, running = false;
    const draw = (t: number) => { ctx.clearRect(0, 0, PW, PH); scene(ctx, t); };
    const loop = (now: number) => {
      raf = 0;
      if (!visible) { running = false; return; }
      if (now - last > 80) { last = now; draw(Math.max(0, now - start) / 1000); }
      raf = requestAnimationFrame(loop);
    };
    draw(reduced ? 2.4 : 0);
    if (!reduced) { running = true; raf = requestAnimationFrame(loop); }
    const io = typeof IntersectionObserver === "function" ? new IntersectionObserver((es) => {
      visible = es[0]?.isIntersecting ?? true;
      if (visible && !running && !reduced) { running = true; raf = requestAnimationFrame(loop); }
    }) : null;
    io?.observe(el);
    return () => { if (raf) cancelAnimationFrame(raf); io?.disconnect(); };
  }, [name]);
  return (
    <div className="thumb" aria-hidden="true" style={{ background: `var(--${tone})` }}>
      <canvas ref={ref} width={PW} height={PH} style={{ display: "block", width: "100%", height: "100%", imageRendering: "pixelated" }} />
    </div>
  );
}
