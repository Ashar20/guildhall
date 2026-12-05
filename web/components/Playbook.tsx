/** One of the agent's lessons (GET /playbook, plus live playbook.lesson events). */
export type LessonView = { id: number; rule: string; taughtBy: string };

/** The agent's playbook: lessons learned from proven steers, each with who taught it. */
export function Playbook({ lessons }: { lessons: LessonView[] }) {
  return (
    <section>
      <h2>Playbook</h2>
      {lessons.length === 0 ? <p>No lessons yet.</p> : (
        <ol>
          {lessons.map((l) => <li key={l.id}>{l.rule} <small>(taught by {l.taughtBy})</small></li>)}
        </ol>
      )}
    </section>
  );
}
