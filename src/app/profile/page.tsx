import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = { title: "Your profile" };
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { assertApproved } from "@/lib/approval";
import { mcpEnabled } from "@/lib/mcp/config";
import { prisma } from "@/lib/prisma";
import { toYmd } from "@/lib/dates";
import { BackLink } from "@/app/_components/BackLink";
import { ProfileForm } from "./ProfileForm";
import { ProfileAnimal } from "./ProfileAnimal";
import { ProfileDepartments } from "./ProfileDepartments";

export default async function ProfilePage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/signin");
  await assertApproved(session.user);

  const [user, departments, avatarOwners] = await Promise.all([
    prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        name: true,
        email: true,
        avatar: true,
        workPhone: true,
        telegramUsername: true,
        memberships: {
          select: {
            role: true,
            department: { select: { id: true, name: true } },
          },
        },
        birthday: true,
        linkedin: true,
        instagram: true,
        aiAccess: true,
      },
    }),
    prisma.department.findMany({
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
    // Animals already spoken for — the picker greys those out.
    prisma.user.findMany({
      where: { avatar: { not: null } },
      select: { avatar: true },
    }),
  ]);
  if (!user) redirect("/signin");

  // Seats they hold (led ones first), and departments still open to join.
  const memberships = [...user.memberships]
    .sort(
      (a, b) =>
        Number(b.role === "LEAD") - Number(a.role === "LEAD") ||
        a.department.name.localeCompare(b.department.name),
    )
    .map((m) => ({
      departmentId: m.department.id,
      name: m.department.name,
      role: m.role,
    }));
  const mine = new Set(memberships.map((m) => m.departmentId));
  const joinable = departments.filter((d) => !mine.has(d.id));

  return (
    <main className="page-wrap">
      <header className="page-head">
        <div>
          <h1 className="page-title">Your profile</h1>
          <p className="mt-1 text-sm text-muted-fg">
            Update your details. Socials appear on{" "}
            <Link href="/team" className="font-medium text-brand hover:underline">
              Team
            </Link>
            .
          </p>
        </div>
        <BackLink href="/dashboard" label="My dashboard" />
      </header>
      <div className="grid items-start gap-4 xl:grid-cols-2">
        <div className="panel">
          <ProfileForm
            defaults={{
              name: user.name ?? "",
              email: user.email ?? "",
              workPhone: user.workPhone ?? "",
              telegramUsername: user.telegramUsername ?? "",
              birthday: user.birthday ? toYmd(user.birthday) : "",
              linkedin: user.linkedin ?? "",
              instagram: user.instagram ?? "",
            }}
          />
        </div>

        <div>
        <ProfileAnimal
          assigned={user.avatar}
          seed={user.email ?? user.name}
          takenByOthers={avatarOwners
            .map((u) => u.avatar as string)
            .filter((e) => e !== user.avatar)}
        />

        <ProfileDepartments memberships={memberships} joinable={joinable} />

        {mcpEnabled() && user.aiAccess && (
          <div className="mt-4 panel">
            <h2 className="sec-title">Claude and ChatGPT</h2>
            <p className="mt-1 text-sm text-muted-fg">
              Use FreshWeek from your own Claude or ChatGPT, and see which apps
              you have connected.
            </p>
            <Link
              href="/connect"
              className="mt-3 inline-block text-sm font-semibold text-brand hover:underline"
            >
              Connect an app
            </Link>
          </div>
        )}
        </div>
      </div>
    </main>
  );
}
