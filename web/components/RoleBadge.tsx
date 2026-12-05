import type { ViewerRole } from "../lib/role";
import styles from "./RoleBadge.module.css";

const LABEL: Record<ViewerRole, string> = {
  client: "Client",
  lead: "Lead",
  steerer: "Steerer",
  applicant: "Applicant",
  certified: "Certified",
  visitor: "Visitor",
};

/** The viewer's role in this room. */
export function RoleBadge({ role }: { role: ViewerRole }) {
  return (
    <span aria-label="Your role" className={styles.badge} data-role={role}>
      {LABEL[role]}
    </span>
  );
}
