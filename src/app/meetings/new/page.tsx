import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { canRecordMeetings, meetingPeople } from "@/lib/meetingNotesJobs";
import { BackLink } from "@/app/_components/BackLink";
import { NewMeetingForm } from "../_components/NewMeetingForm";

export const metadata: Metadata = { title: "New meeting" };

export default async function NewMeetingPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);
  if (!canRecordMeetings(session.user.email)) redirect("/meetings");

  const people = await meetingPeople();

  return (
    <div className="mx-auto w-full max-w-3xl flex-1 px-4 py-8">
      <header className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-ink">New meeting</h1>
          <p className="mt-1 text-sm text-muted-fg">
            Note who&apos;s here, then record. You can change the list later.
          </p>
        </div>
        <BackLink href="/meetings" label="Meetings" />
      </header>
      <NewMeetingForm people={people} />
    </div>
  );
}
