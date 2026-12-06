"use client";
import { useEffect, useRef } from "react";
import { drawAgent } from "../lib/pixel";

/** [body, face] pastel pairs, one per generation (cycling). */
const TONES: [string, string][] = [["#e096b3", "#f9d6e2"], ["#6fb28f", "#b9e3cb"], ["#a99be0", "#e2d9f8"], ["#dfc35e", "#fbf0bd"]];

/** A fleet agent's little robot: it bobs and blinks (still and grey once retired). Decorative. */
export function PixelAvatar({ generation, retired }: { generation: number; retired: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = ref.current;
    const ctx = el?.getContext?.("2d");
    if (!el || !ctx) return;
    const tone = TONES[Math.max(0, generation - 1) % TONES.length]!;
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const start = performance.now();
    drawAgent(ctx, 0, tone, retired);
    if (retired || reduced) return;
    const id = window.setInterval(() => drawAgent(ctx, Math.max(0, performance.now() - start) / 1000, tone, false), 120);
    return () => window.clearInterval(id);
  }, [generation, retired]);
  return <canvas ref={ref} width={16} height={16} aria-hidden="true" style={{ width: 48, height: 48, imageRendering: "pixelated", flex: "none" }} />;
}
