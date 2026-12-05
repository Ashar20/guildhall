import styles from "./Audiences.module.css";

const WHO = [
  {
    who: "Clients",
    body: "Get an audit where every reported bug arrives with a passing exploit test. The reward leaves escrow only when your lead approves the job.",
    href: "/post",
    cta: "Post a task",
  },
  {
    who: "Steerers",
    body: "Point the agent at the bug you suspect. When the test proves it, you share the fee and the credit is written to your ENS name, where every future room can read it.",
    href: "/register",
    cta: "Get certified",
  },
  {
    who: "Leads",
    body: "Run the room: approve members once the client hands that to you, credit the steers that were proven and release the escrow, for a fee agreed when the task is posted.",
    href: "/tasks",
    cta: "Find a room to lead",
  },
];

export function Audiences() {
  return (
    <section aria-labelledby="who-title" className={styles.section}>
      <h2 id="who-title" className={styles.title}>Who it&rsquo;s for</h2>
      <ul className={styles.list}>
        {WHO.map((w) => (
          <li key={w.who} className={styles.item}>
            <h3 className={styles.who}>{w.who}</h3>
            <p className={styles.body}>{w.body}</p>
            <a href={w.href} className={styles.link}>{w.cta}</a>
          </li>
        ))}
      </ul>
    </section>
  );
}
