import styles from "./SiteHeader.module.css";

const NAV = [
  { href: "/tasks", label: "Tasks" },
  { href: "/fleet", label: "Fleet" },
  { href: "/post", label: "Post a task" },
  { href: "/devices", label: "Devices" },
  { href: "/register", label: "Get certified" },
  { href: "/vouch", label: "Vouch" },
];

export function SiteHeader() {
  return (
    <header className={styles.header}>
      <div className={styles.inner}>
        <a href="/" className={styles.mark} aria-label="Guildhall home">
          <svg className={styles.seal} viewBox="0 0 32 32" aria-hidden="true">
            <circle cx="16" cy="16" r="14.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
            <circle cx="16" cy="16" r="11" fill="none" stroke="currentColor" strokeWidth="0.6" strokeDasharray="1.2 1.6" />
            <path d="M10 22V13l6-4 6 4v9M13.5 22v-5h5v5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
          </svg>
          <span>Guildhall</span>
        </a>
        <nav aria-label="Main" className={styles.nav}>
          {NAV.map((n) => (
            <a key={n.href} href={n.href}>{n.label}</a>
          ))}
        </nav>
      </div>
    </header>
  );
}
