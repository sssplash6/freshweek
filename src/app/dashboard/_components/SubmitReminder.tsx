import { WarningIcon } from "./icons";

/**
 * Full-width amber alert pinned above the dashboard, shown on every visit
 * until the current period's goals have been submitted at least once
 * (submittedAt set). Points at the Submit control further down the page.
 */
export function SubmitReminder({ scope }: { scope: "week" | "month" }) {
  return (
    <div className="border-b border-amber-200 bg-amber-50 px-4 py-2.5">
      <div className="mx-auto flex w-full max-w-6xl items-center justify-center gap-2.5">
        <WarningIcon className="h-4 w-4 shrink-0 text-amber-700" />
        <p className="text-sm text-amber-800">
          {/* One template string: this Next's compiler eats the JSX space
              between the {scope} expression and the entity-bearing text. */}
          <span className="font-semibold">
            {`Your goals for this ${scope} aren’t submitted yet`}
          </span>
          {" — don’t forget to hit the Submit button below."}
        </p>
      </div>
    </div>
  );
}
