type IconProps = { className?: string };

/** A cute little dumpster/trash bin used for all delete actions. */
export function TrashIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {/* lid + little handle */}
      <path d="M4 7.5h16" />
      <path d="M9.5 7.5l.4-1.4a1 1 0 0 1 .96-.72h2.28a1 1 0 0 1 .96.72l.4 1.4" />
      {/* rounded bin body */}
      <path d="M6 7.5l.7 11a2 2 0 0 0 2 1.9h6.6a2 2 0 0 0 2-1.9l.7-11" />
      {/* smiley-ish ridges */}
      <path d="M10 11.5v5" />
      <path d="M14 11.5v5" />
    </svg>
  );
}

/** A pencil — used for edit actions. */
export function PencilIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M16.5 4.5l3 3L8 19l-3.5.5L5 16z" />
      <path d="M14.5 6.5l3 3" />
    </svg>
  );
}

/** A circle with a check — used for the "mark as completed" action. */
export function CheckCircleIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 12.2l2.4 2.4 4.6-4.8" />
    </svg>
  );
}

/** A flag, for a goal's priority. Its colour says which; grey means none set. */
export function FlagIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M5 2.6c.7 0 1.2.5 1.2 1.2v.2h11.5c1 0 1.5 1.1.9 1.9l-2.2 2.9 2.2 2.9c.6.8.1 1.9-.9 1.9H6.2v6.6a1.2 1.2 0 0 1-2.4 0V3.8c0-.7.5-1.2 1.2-1.2z" />
    </svg>
  );
}

/** A calendar icon — used for setting a goal's deadline. */
export function CalendarIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path
        fillRule="evenodd"
        d="M7.5 2.2c.7 0 1.2.5 1.2 1.2v.5h6.6v-.5a1.2 1.2 0 0 1 2.4 0v.6a4 4 0 0 1 3.7 4v9.5a4 4 0 0 1-4 4H6.6a4 4 0 0 1-4-4V8a4 4 0 0 1 3.7-4v-.6c0-.7.5-1.2 1.2-1.2zM5 10v7.2c0 1.2.9 2 2 2h10c1.1 0 2-.8 2-2V10z"
      />
    </svg>
  );
}

/** A small "send / delegate" icon (paper plane). */
export function ShareIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M21.7 3.7 15 20.8c-.4 1-1.8 1-2.2 0l-2.3-5.9 5-5.5-6.2 4.2-5.6-2.4c-1-.4-1-1.8.1-2.2l16.5-6.6c.9-.3 1.7.5 1.4 1.3z" />
    </svg>
  );
}

/** A chevron that points right; rotate with a class to point down. */
export function ChevronIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}

/** A pencil — used for "edit" affordances. */
export function PenIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
    </svg>
  );
}

/** A left-pointing arrow — used for "back" navigation buttons. */
export function ArrowLeftIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M19 12H5" />
      <path d="M11 6l-6 6 6 6" />
    </svg>
  );
}

/** A closed padlock — marks something scoped to another department. */
export function LockIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path
        fillRule="evenodd"
        d="M12 2.3a5 5 0 0 1 5 5v2.3h.3a2.7 2.7 0 0 1 2.7 2.7v6.5a2.7 2.7 0 0 1-2.7 2.7H6.7A2.7 2.7 0 0 1 4 18.8v-6.5a2.7 2.7 0 0 1 2.7-2.7H7V7.3a5 5 0 0 1 5-5zm0 2.3a2.7 2.7 0 0 0-2.7 2.7v2.3h5.4V7.3A2.7 2.7 0 0 0 12 4.6z"
      />
    </svg>
  );
}

/** A sun — the light half of the theme toggle. */
export function SunIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="5" />
      <path
        d="M12 2.2v1.9M12 19.9v1.9M2.2 12h1.9M19.9 12h1.9M5.1 5.1l1.3 1.3M17.6 17.6l1.3 1.3M18.9 5.1l-1.3 1.3M6.4 17.6l-1.3 1.3"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** A crescent moon — the dark half of the theme toggle. */
export function MoonIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M20.3 14.4c.6-.3 1.2.3 1 .9A9.7 9.7 0 1 1 8.7 2.7c.6-.2 1.2.4.9 1a8 8 0 0 0 10.7 10.7z" />
    </svg>
  );
}

/** A speech bubble — used for the "share feedback" action. */
export function ChatIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M12 2.9c5.5 0 9.8 3.6 9.8 8.2s-4.3 8.2-9.8 8.2c-1 0-1.9-.1-2.8-.3l-3.9 2.1c-.8.4-1.7-.3-1.5-1.2l.7-3.1c-1.4-1.5-2.3-3.5-2.3-5.7 0-4.6 4.3-8.2 9.8-8.2z" />
    </svg>
  );
}

/** A magnifier — used for search fields. */
export function SearchIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m16.5 16.5 4 4" />
    </svg>
  );
}

/** A plus — used for "add" actions. */
export function PlusIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/** A cross — used for dismiss/close actions. */
export function XIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}

/** An open eye: "show" on something that's hidden. */
export function EyeIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.8" />
    </svg>
  );
}

/** A struck-through eye: "hide" on something that's showing. */
export function EyeOffIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.8" />
      <path d="M4 4l16 16" />
    </svg>
  );
}

/** A tick, for something chosen or done. */
export function CheckIcon({ className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M3.5 8.5l3 3 6-6.5" />
    </svg>
  );
}

/** A warning triangle, for what still needs doing. */
export function WarningIcon({ className }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path
        fillRule="evenodd"
        d="M9.9 3.2a2.4 2.4 0 0 1 4.2 0l8 14.2a2.4 2.4 0 0 1-2.1 3.6H4a2.4 2.4 0 0 1-2.1-3.6zM12 7.7c-.7 0-1.2.6-1.2 1.2l.3 4.5a.9.9 0 0 0 1.8 0l.3-4.5c0-.6-.5-1.2-1.2-1.2zm0 7.9a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4z"
      />
    </svg>
  );
}
