"use client";
import { useEffect, useRef, useState } from "react";
import { AsciiArt } from "../AsciiArt";
import type { SceneName } from "../../lib/ascii-scenes";
import styles from "./Products.module.css";

const PRODUCTS: { title: string; sub: string; net: string; body: string; href: string; cta: string; scene: SceneName; tone: string }[] = [
  { title: "Rooms", sub: "One ENS name per job", net: "ENS", body: "Every job lives in an ENS-named room. Its rules are text records.", href: "/tasks", cta: "Open tasks", scene: "rooms", tone: "sky" },
  { title: "Agent fleet", sub: "Hired, rated, spawned, retired", net: "Tachi", body: "Agents register on Tachi, get hired through escrow, and are rated.", href: "/fleet", cta: "See the fleet", scene: "fleet", tone: "lilac" },
  { title: "Governed account", sub: "Spending waits for the owner", net: "Bloxchain", body: "The fleet acts through a governed account. Funding waits for approval.", href: "/fleet", cta: "Held requests", scene: "vault", tone: "butter" },
];

/**
 * § 04. Scrolling through this section steps through the products: the index on the left and the one small card on
 * the right follow the scroll position. Clicking an item scrolls to it. All three cards stay in the page for
 * assistive technology; only the current one is visible.
 */
export function Products() {
  const section = useRef<HTMLElement>(null);
  const [p, setP] = useState(0);
  const n = PRODUCTS.length;
  const active = Math.min(n - 1, Math.floor(p * n));

  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      const el = section.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const span = r.height - window.innerHeight;
      setP(span > 0 ? Math.min(1, Math.max(0, -r.top / span)) : 0);
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  const go = (i: number) => {
    const el = section.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const span = r.height - window.innerHeight;
    const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.scrollTo({ top: window.scrollY + r.top + ((i + 0.5) / n) * span, behavior: reduced ? "auto" : "smooth" });
  };

  return (
    <section id="products" ref={section} aria-labelledby="products-title" className={styles.section}>
      <div className={styles.sticky}>
        <div className={styles.head}>
          <p className="eyebrow"><b>§ 04</b> · Products</p>
          <h2 id="products-title" className="section-title">One job, three moving parts.</h2>
        </div>
        <div className={styles.stage}>
          <div>
            <ol className={styles.index} aria-label="Products">
              {PRODUCTS.map((x, i) => (
                <li key={x.title}>
                  <button type="button" className={styles.item} aria-current={i === active ? "true" : undefined} onClick={() => go(i)}>
                    <span className={styles.idx}>{String(i + 1).padStart(2, "0")}</span>
                    <span>{x.title}</span>
                    <span className={styles.sub}>{x.sub}</span>
                  </button>
                </li>
              ))}
            </ol>
            <div className={styles.rail} aria-hidden="true"><div className={styles.fill} style={{ width: `${Math.round(p * 100)}%` }} /></div>
          </div>
          <div className={styles.stack}>
            {PRODUCTS.map((x, i) => (
              <article key={x.title} className={styles.panel} data-active={i === active} aria-hidden={i === active ? undefined : true}>
                <AsciiArt name={x.scene} tone={x.tone} />
                <div className={styles.row}>
                  <h3>{x.title}</h3>
                  <span className="chip" data-tone="proven">Live · {x.net}</span>
                </div>
                <p>{x.body}</p>
                <a className={styles.more} href={x.href} tabIndex={i === active ? undefined : -1}>{x.cta} →</a>
              </article>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
