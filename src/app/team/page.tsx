import type { Metadata } from "next";
import { redirect } from "next/navigation";

export const metadata: Metadata = { title: "Team" };
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { teamRoster } from "@/lib/teamRoster";
import { BackLink } from "@/app/_components/BackLink";
import { TeamDirectory } from "./_components/TeamDirectory";

export default async function TeamPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);

  const rows = await teamRoster(session.user.id);

  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8">
      <header className="mb-8 flex items-start justify-between gap-4">
        <div>
          <h1 className="mt-1 text-2xl font-bold text-ink">Team</h1>
          <p className="mt-1 text-sm text-muted-fg">
            {`${rows.length} ${rows.length === 1 ? "person" : "people"} · ${
              rows.filter((r) => r.lead).length
            } department leads`}
          </p>
        </div>
        <BackLink href="/dashboard" label="My dashboard" />
      </header>

      {rows.length === 0 ? (
        <p className="text-sm text-muted-fg">
          No members yet. People show up here once they finish onboarding and
          fill in their profile.
        </p>
      ) : (
        <TeamDirectory rows={rows} />
      )}
    </main>
  );
}
