import type { ViewerRole } from "../lib/role";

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
    <span aria-label="Your role" style={{ border: "1px solid currentColor", borderRadius: 999, padding: "0.05rem 0.6rem", fontSize: "0.85em" }}>
      {LABEL[role]}
    </span>
  );
}
