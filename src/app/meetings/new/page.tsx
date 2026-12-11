import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { meetingPeople } from "@/lib/meetingNotesJobs";
import { BackLink } from "@/app/_components/BackLink";
import { NewMeetingForm } from "../_components/NewMeetingForm";

export const metadata: Metadata = { title: "New meeting" };

export default async function NewMeetingPage({
  searchParams,
}: {
  searchParams: Promise<{ upload?: string }>;
}) {
  const session = await auth();
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);

  const people = await meetingPeople();
  const upload = (await searchParams).upload != null;

  return (
    <div className="mx-auto w-full max-w-3xl flex-1 px-4 py-8">
      <header className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-ink">{upload ? "Upload notes" : "New meeting"}</h1>
          <p className="mt-1 text-sm text-muted-fg">
            {upload
              ? "For a meeting that wasn't recorded here. Note who was there, then add its notes as a PDF. You can change the list later."
              : "Note who's here, then record. You can change the list later."}
          </p>
        </div>
        <BackLink href="/meetings" label="Meetings" />
      </header>
      <NewMeetingForm people={people} me={session.user.id} upload={upload} />
    </div>
  );
}
