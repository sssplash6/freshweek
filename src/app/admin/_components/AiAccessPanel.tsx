import { resolveAvatar } from "@/lib/avatar";
import type { AiPerson } from "@/lib/adminPanel";
import { AiAccessSwitch } from "./AiAccessSwitch";

/** Who may use FreshWeek from their own Claude or ChatGPT, one switch each. */
export function AiAccessPanel({ people }: { people: readonly AiPerson[] }) {
  return (
    <section className="sec">
      <div className="sec-head">
        <h2>Claude and ChatGPT</h2>
        <p className="mt-1 text-sm text-muted-fg">
          On for {people.filter((one) => one.aiAccess).length} of{" "}
          {people.length}. Off for everybody until you turn it on. Turning it
          off disconnects their apps at once.
        </p>
      </div>
      <ul className="panel flex flex-col">
        {people.map((one) => {
          const avatar = resolveAvatar(one.avatar, one.email ?? one.id);
          const name = one.name ?? one.email ?? "—";
          return (
            <li
              key={one.id}
              className="flex items-center gap-3 border-b border-line/60 py-2.5 last:border-0"
            >
              <span
                aria-hidden="true"
                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-base ${avatar.bg}`}
              >
                {avatar.emoji}
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-ink">{name}</p>
                {one.name && one.email && (
                  <p className="truncate text-xs text-muted-fg">{one.email}</p>
                )}
              </div>
              <AiAccessSwitch userId={one.id} name={name} on={one.aiAccess} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
