import styles from "./SiteHeader.module.css";

type Link = { href: string; title: string; desc: string; external?: boolean };
const MENUS: { label: string; links: Link[] }[] = [
  { label: "Product", links: [
    { href: "/tasks", title: "Tasks", desc: "Open rooms looking for steerers" },
    { href: "/post", title: "Post a task", desc: "Open a room and fund the escrow" },
    { href: "/fleet", title: "Fleet", desc: "Agents, their lineage and their ratings" },
  ] },
  { label: "Steerers", links: [
    { href: "/register", title: "Get certified", desc: "Mint your certification name on ENS" },
    { href: "/vouch", title: "Vouch for someone", desc: "Sponsor a new steerer's certification" },
    { href: "/devices", title: "Devices", desc: "Steer from a passkey, revoke it any time" },
  ] },
  { label: "Sections", links: [
    { href: "/#manifesto", title: "Manifesto", desc: "Why a proof beats an opinion" },
    { href: "/#principles", title: "Principles", desc: "The four rules the system is built around" },
    { href: "/#products", title: "Products", desc: "Rooms, the agent fleet, the governed account" },
    { href: "/#architecture", title: "Architecture", desc: "The stack, layer by layer, and the payout split" },
    { href: "/#live", title: "Live numbers", desc: "What the room server has counted" },
    { href: "/#faq", title: "Questions", desc: "Things people ask first" },
  ] },
  { label: "Network", links: [
    { href: "https://sepolia.app.ens.domains/guildhall.eth", title: "ENS (Sepolia)", desc: "The names behind rooms, certs and agents", external: true },
    { href: "https://signet.tachibtcscan.com/", title: "Tachi explorer", desc: "Escrow and agent registry on Bitcoin Signet", external: true },
    { href: "https://bloxchain.app", title: "Bloxchain", desc: "The governed account that runs the fleet", external: true },
  ] },
];

export function SiteHeader() {
  return (
    <header className={styles.header}>
      <div className={styles.inner}>
        <a href="/" className={styles.mark} aria-label="Guildhall home">
          <img className={styles.logo} src="/logo.png" alt="GUIDL" height={22} />
        </a>
        <nav aria-label="Main" className={styles.nav}>
          <ul className={styles.menus}>
            {MENUS.map((m) => (
              <li key={m.label} className={styles.menu}>
                <button type="button" className={styles.trigger} aria-haspopup="true">{m.label}</button>
                <div className={styles.panel}>
                  {m.links.map((l) => (
                    <a key={l.href} href={l.href} className={styles.item} aria-label={l.title} aria-describedby={`d-${l.href.replace(/\W+/g, "-")}`} {...(l.external ? { target: "_blank", rel: "noreferrer" } : {})}>
                      <span className={styles.itemTitle}>{l.title}</span>
                      <span className={styles.itemDesc} id={`d-${l.href.replace(/\W+/g, "-")}`}>{l.desc}</span>
                    </a>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </nav>
        <div className={styles.right}>
          <span className="chip" data-tone="held" title="Names on ENS Sepolia, escrow on Tachi Bitcoin Signet">Testnet</span>
          <a className="btn btn-primary" href="/tasks">Browse tasks</a>
        </div>
      </div>
    </header>
  );
}
