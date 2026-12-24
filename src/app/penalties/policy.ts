// The written penalty policy, digitized from the company sheet. Amounts here
// are the policy; the matrix below is what's actually been issued.
export const POLICY: {
  title: string;
  scope: string;
  edge: string;
  heading: string;
  chip: string;
  rows: { label: string; amount: string; emphasis?: boolean }[];
  note: string | null;
}[] = [
  {
    title: "Absences",
    scope: "Only department leaders",
    edge: "border-t-red-400",
    heading: "text-red-700",
    chip: "bg-red-50 text-red-700",
    rows: [
      { label: "1st absence", amount: "$40" },
      { label: "2nd absence in a row", amount: "$60" },
      { label: "3rd absence in a row", amount: "$80" },
      {
        label: "Every consecutive absence",
        amount: "plus $20",
        emphasis: true,
      },
    ],
    note: null,
  },
  {
    title: "Late attendance",
    scope: "Only department leaders",
    edge: "border-t-orange-400",
    heading: "text-orange-700",
    chip: "bg-orange-50 text-orange-700",
    rows: [
      { label: "Up to 10 minutes", amount: "$20" },
      { label: "10 to 20 minutes", amount: "$30" },
      { label: "20+ minutes", amount: "Absence", emphasis: true },
    ],
    note: null,
  },
  {
    title: "Weekly goals & reports",
    scope: "Only department leaders",
    edge: "border-t-brand",
    heading: "text-brand",
    chip: "bg-brand-soft text-brand",
    rows: [
      { label: "Late submission", amount: "$20" },
      { label: "Non-submission", amount: "$40" },
    ],
    note: "You need to submit BOTH goals and report to avoid a penalty.",
  },
  {
    title: "Communication",
    scope: "All team members",
    edge: "border-t-violet-400",
    heading: "text-violet-700",
    chip: "bg-violet-50 text-violet-700",
    rows: [
      { label: "No response within 2 business days (Mon–Fri)", amount: "$10" },
    ],
    note: "How to report: use the form above, or send a screenshot of the unanswered message on Telegram (@gapyearingdoesntsuck).",
  },
];

export const POLICY_EXCEPTIONS =
  "Exceptions apply for legitimate excuses — illness, bereavement, a genuine emergency.";
