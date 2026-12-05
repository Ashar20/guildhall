import styles from "./Playbook.module.css";

/** One of the agent's lessons (GET /playbook, plus live playbook.lesson events). */
export type LessonView = { id: number; rule: string; taughtBy: string };

/** The agent's playbook: lessons learned from proven steers, each with who taught it. */
export function Playbook({ lessons }: { lessons: LessonView[] }) {
  return (
    <section className={styles.playbook} aria-labelledby="playbook-title">
      <h2 id="playbook-title" className={styles.title}>Playbook</h2>
      <p className={styles.lede}>What the agent has learned from proven steers, and who taught it.</p>
      {lessons.length === 0 ? <p className={styles.empty}>No lessons yet.</p> : (
        <ol className={styles.lessons}>
          {lessons.map((l) => <li key={l.id}><span className={styles.rule}>{l.rule}</span> <small>(taught by {l.taughtBy})</small></li>)}
        </ol>
      )}
    </section>
  );
}
