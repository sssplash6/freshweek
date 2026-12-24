import type { Metadata } from "next";
import { redirect } from "next/navigation";

export const metadata: Metadata = { title: "Penalties" };
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { prisma } from "@/lib/prisma";
import { isAdmin } from "@/lib/admin";
import { resolveAvatar } from "@/lib/avatar";
import { formatMoney } from "@/lib/penalties";
import Link from "next/link";
import { BackLink } from "@/app/_components/BackLink";
import { ReportForm } from "./_components/ReportForm";
import { PenaltyMatrix } from "./_components/PenaltyMatrix";
import { FineArchive } from "./_components/FineArchive";
import { LedgerBar } from "./_components/LedgerBar";
import { fineLedger, finedPeople } from "./ledger";
import { POLICY, POLICY_EXCEPTIONS } from "./policy";

export default async function PenaltiesPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);

  const viewerIsAdmin = isAdmin(session.user.email);

  // Everyone can report a colleague, so everyone gets the roster.
  const users = await prisma.user.findMany({
    orderBy: [{ name: "asc" }, { email: "asc" }],
    select: { id: true, name: true, email: true, avatar: true },
  });

  // Who owes what across the team is admin-only, so only admins fetch it.
  const finedUsers = viewerIsAdmin ? await finedPeople() : [];
  const { rows, archiveRows, grandOutstanding, grandPaid } =
    fineLedger(finedUsers);

  // What's waiting on the admin team, and what this person has filed — the
  // number is the point of the link, so it's fetched rather than guessed.
  const reportCount = await prisma.colleagueReport.count({
    where: viewerIsAdmin
      ? { status: "OPEN" }
      : { reporterId: session.user.id },
  });

  const colleagues = users
    .filter((u) => u.id !== session.user.id)
    .map((u) => {
      const av = resolveAvatar(u.avatar, u.email ?? u.id);
      return { id: u.id, name: u.name ?? u.email ?? "—", emoji: av.emoji, bg: av.bg };
    });

  return (
    <div className="mx-auto w-full max-w-5xl flex-1 px-4 py-8">
      <header className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="mt-1 text-2xl font-bold text-ink">Penalties</h1>
          <p className="mt-1 text-sm text-muted-fg">
            {viewerIsAdmin
              ? "The penalty policy, everyone’s current fines, and a direct line to report a colleague."
              : "The penalty policy and a direct line to report a colleague. Your own fines are on your dashboard."}
          </p>
        </div>
        <BackLink href="/dashboard" label="Dashboard" />
      </header>

      <ReportForm colleagues={colleagues} />

      {/* Where a filed report goes next. Reports used to be a notification and
          nothing else; this is the desk they sit on. */}
      <div className="mt-2 flex justify-end">
        <Link
          href="/penalties/reports"
          className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-muted-fg transition hover:bg-canvas hover:text-ink"
        >
          {viewerIsAdmin
            ? `Reports filed${reportCount > 0 ? ` · ${reportCount} open` : ""}`
            : `Reports you've filed${reportCount > 0 ? ` · ${reportCount}` : ""}`}
        </Link>
      </div>

      <section className="mt-8">
        <h2 className="mb-3 px-1 text-sm font-semibold text-ink">
          Penalty policy
        </h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {POLICY.map((p) => (
            <div
              key={p.title}
              className={`rounded-xl border border-line border-t-2 bg-surface p-4 ${p.edge}`}
            >
              <div className="flex items-baseline justify-between gap-3">
                <h3 className={`text-sm font-bold ${p.heading}`}>{p.title}</h3>
                <span className="shrink-0 rounded-full bg-canvas px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-fg">
                  {p.scope}
                </span>
              </div>
              <ul className="mt-3 flex flex-col">
                {p.rows.map((r) => (
                  <li
                    key={r.label}
                    className="flex items-center justify-between gap-3 border-t border-line py-2 text-sm first:border-t-0"
                  >
                    <span
                      className={
                        r.emphasis ? "italic text-muted-fg" : "text-ink"
                      }
                    >
                      {r.label}
                    </span>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-bold tabular-nums ${p.chip}`}
                    >
                      {r.amount}
                    </span>
                  </li>
                ))}
              </ul>
              {p.note && (
                <p className="mt-2 border-t border-line pt-2 text-xs italic text-muted-fg">
                  {p.note}
                </p>
              )}
            </div>
          ))}
        </div>
        <p className="mt-3 px-1 text-xs text-muted-fg">
          {POLICY_EXCEPTIONS}
        </p>
      </section>

      {viewerIsAdmin && (grandOutstanding > 0 || grandPaid > 0) && (
        <section className="mt-8">
          <h2 className="mb-3 px-1 text-sm font-semibold text-ink">
            Where the team stands
          </h2>
          <LedgerBar settled={grandPaid} outstanding={grandOutstanding} />
        </section>
      )}

      {viewerIsAdmin && (
        <section className="mt-8">
          <h2 className="mb-1 px-1 text-sm font-semibold text-ink">
            Active fines
          </h2>
          <p className="mb-3 px-1 text-xs text-muted-fg">
            Outstanding fines by reason — what each person still owes. Tap a
            person to see each fine. Settle any amount once it&rsquo;s been cut
            from their salary: it clears their oldest fines first, and whatever
            it doesn&rsquo;t cover stays here as a part-paid balance.
          </p>
          {rows.length > 0 ? (
            <PenaltyMatrix
              rows={rows}
              grandOutstanding={grandOutstanding}
              viewerIsAdmin={viewerIsAdmin}
            />
          ) : (
            <div className="rounded-xl border border-line bg-surface px-4 py-8 text-center">
              <p className="text-sm font-semibold text-green-700">
                No outstanding fines 🎉
              </p>
              <p className="mt-1 text-xs text-muted-fg">
                Everyone&rsquo;s all settled up.
              </p>
            </div>
          )}
        </section>
      )}

      {viewerIsAdmin && archiveRows.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-1 px-1 text-sm font-semibold text-ink">
            Settled
          </h2>
          <p className="mb-3 px-1 text-xs text-muted-fg">
            Every settlement recorded — cut from a salary and put against their
            fines. {formatMoney(grandPaid)} paid to date. Tap a person for the
            receipts; undo one and the fines it paid go back to outstanding.
          </p>
          <FineArchive rows={archiveRows} viewerIsAdmin={viewerIsAdmin} />
        </section>
      )}
    </div>
  );
}
