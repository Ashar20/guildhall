import { PixelArt } from "../PixelArt";
import type { PixelSceneName } from "../../lib/pixel";

const EXAMPLES: { title: string; steer: string; scene: PixelSceneName; tone: string; tag: string }[] = [
  { title: "Reentrancy", steer: "check withdraw() for reentrancy", scene: "reenter", tone: "rose", tag: "in the demo" },
  { title: "Open setter", steer: "who can call setFee()?", scene: "setter", tone: "sky", tag: "example" },
  { title: "Unchecked call", steer: "is the call result checked?", scene: "unchecked", tone: "lilac", tag: "example" },
  { title: "Rounding", steer: "what does 1 wei round to?", scene: "rounding", tone: "butter", tag: "example" },
  { title: "Stale price", steer: "how old can the price be?", scene: "stale", tone: "peach", tag: "example" },
  { title: "Endless loop", steer: "what if the list keeps growing?", scene: "loop", tone: "mint", tag: "example" },
];

export function Bento() {
  return (
    <section id="steers" aria-labelledby="bento-title" className="section">
      <p className="eyebrow"><b>§ 04b</b> · What a steer looks like</p>
      <h2 id="bento-title" className="section-title">A hint in, a test out.</h2>
      <ul className="cells cols-3">
        {EXAMPLES.map((e) => (
          <li key={e.title} className="cell">
            <PixelArt name={e.scene} tone={e.tone} />
            <h3>{e.title}</h3>
            <p><q>{e.steer}</q></p>
            <span className="chip" data-tone={e.tag === "example" ? undefined : "proven"} style={{ justifySelf: "start" }}>{e.tag}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
