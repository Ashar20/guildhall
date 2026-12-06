import { PixelArt } from "../PixelArt";
import type { PixelSceneName } from "../../lib/pixel";

const WHO: { who: string; body: string; href: string; cta: string; scene: PixelSceneName; tone: string }[] = [
  { who: "Clients", body: "Proofs, not reports.", href: "/post", cta: "Post a task", scene: "post", tone: "peach" },
  { who: "Steerers", body: "Credit on your ENS name.", href: "/register", cta: "Get certified", scene: "steer", tone: "mint" },
  { who: "Leads", body: "Approve, credit, release.", href: "/tasks", cta: "Find a room to lead", scene: "prove", tone: "lilac" },
];

export function Audiences() {
  return (
    <section aria-labelledby="who-title" className="section">
      <p className="eyebrow"><b>§ 06b</b> · Who it&rsquo;s for</p>
      <h2 id="who-title" className="section-title">Three seats at the table.</h2>
      <ul className="cells cols-3">
        {WHO.map((w) => (
          <li key={w.who} className="cell">
            <PixelArt name={w.scene} tone={w.tone} />
            <h3>{w.who}</h3>
            <p>{w.body}</p>
            <a href={w.href}>{w.cta} →</a>
          </li>
        ))}
      </ul>
    </section>
  );
}
