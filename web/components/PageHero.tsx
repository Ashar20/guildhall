import type { ReactNode } from "react";
import { AsciiArt } from "./AsciiArt";
import type { SceneName } from "../lib/ascii-scenes";

/** The heading block of an app page: eyebrow, title, one line, and an animated ASCII scene beside it. */
export function PageHero({ eyebrow, title, children, scene, tone }: { eyebrow: string; title: string; children?: ReactNode; scene: SceneName; tone: string }) {
  return (
    <header className="page-head page-hero">
      <div>
        <p className="eyebrow">{eyebrow}</p>
        <h1>{title}</h1>
        {children}
      </div>
      <AsciiArt name={scene} tone={tone} />
    </header>
  );
}
