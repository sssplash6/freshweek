// Which desk a pay request goes to first, in words: the line beside Submit on
// the filing form. Pure and client-safe, because on a split request the answer
// changes with what is typed. The seats behind it are read on the server
// (approvingLeadsFor, payDepartmentsFor), the same as when it is submitted.

/**
 * Whether a department gets a part in a split request. One paying $0 is
 * dropped, since there is nothing for its lead to approve or pay, unless the
 * bonuses, fines and expenses go with it or the Freshlog hours ride on it.
 * `null` is a salary box still empty: it counts, because it will hold a figure.
 */
export function makesPart(p: {
  salary: number | null;
  carriesLedger: boolean;
  carriesHours: boolean;
}): boolean {
  return p.salary === null || p.salary > 0 || p.carriesLedger || p.carriesHours;
}

/** Who has to approve before finance pays: a lead, only the filer, or nobody. */
export type Approver = "lead" | "self" | null;

/**
 * The approvers read on the server, from the filer's side. A lead approves
 * their own request, so the filer can be on the list. They count as "self"
 * only when nobody else is on it.
 */
export function approverFor(filerId: string, approverIds: readonly string[]): Approver {
  if (approverIds.length === 0) return null;
  return approverIds.every((id) => id === filerId) ? "self" : "lead";
}

/**
 * What the button does and who gets the request. A lead who has to approve it
 * comes before finance, and an edit goes back to them every time. With nobody
 * to approve it, it goes straight to finance. The line says "paid", not by whom:
 * once approved, the lead can settle it as well as finance (requirePayer).
 *
 * On a split request `parts` holds the departments that get a part, and one of
 * them having an approver is enough for the whole request to wait
 * (submitPayroll in app/payroll/actions.ts).
 */
export function submitNote({
  edit,
  ...to
}: { edit: boolean } & (
  | { approver: Approver; parts?: undefined }
  | { parts: readonly { approver: Approver }[] }
)): string {
  const split = to.parts !== undefined;
  const approvers = to.parts ? to.parts.map((p) => p.approver) : [to.approver];
  if (approvers.includes("lead")) {
    const sends = split
      ? "sends each part to that department's lead"
      : "sends it to your department lead";
    return edit
      ? `Rebuilds your invoice PDF and ${sends} again.`
      : `Generates your invoice PDF and ${sends}. It is paid once they approve.`;
  }
  if (approvers.includes("self")) {
    return edit
      ? "Rebuilds your invoice PDF. You approve it again on your lead desk."
      : "Generates your invoice PDF. You approve it yourself on your lead desk, then it can be paid.";
  }
  return edit
    ? "Rebuilds your invoice PDF and tells finance it changed."
    : "Generates your invoice PDF and sends it to finance for payment.";
}
