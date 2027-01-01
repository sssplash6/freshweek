import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { auth } from "@/auth";
import { isDailyReporter, isDailyReportRecipient } from "@/lib/dailyReports";
import { isAdmin } from "@/lib/admin";
import { isMarketingUser } from "@/lib/marketingAccess";
import { mcpEnabled } from "@/lib/mcp/config";
import { prisma } from "@/lib/prisma";
import { isLead } from "@/lib/team";
import { SiteNav, type NavUser } from "./_components/SiteNav";
import { Toaster } from "./_components/Toaster";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: {
    template: "%s · FreshWeek",
    default: "FreshWeek",
  },
  description: "Track up to 5 weekly goals and their subtasks.",
};

// Runs synchronously during HTML parsing, before first paint: apply the saved
// theme (or the OS preference when none is saved) so there's no light-mode
// flash. `suppressHydrationWarning` on <html> lets this win over the SSR default.
const themeScript = `(function(){try{var t=localStorage.getItem("theme");if(t!=="light"&&t!=="dark"){t=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"}document.documentElement.setAttribute("data-theme",t)}catch(e){}})()`;

/**
 * Who the menu is for, and which of the opt-in links they get: "Daily reports"
 * for the people in that loop, "Content plan" for marketing, admins and leads,
 * "My department" for leads, "Admin panel" for admins. Each flag is the check
 * the page itself runs, so the menu never offers a page that turns them away.
 */
async function navUser(user: {
  id: string;
  name?: string | null;
  email?: string | null;
}): Promise<NavUser> {
  const [me, showMarketing] = await Promise.all([
    prisma.user
      .findUnique({
        where: { id: user.id },
        select: { name: true, avatar: true, aiAccess: true, memberships: { select: { role: true } } },
      })
      .catch(() => null),
    isMarketingUser(user).catch(() => false),
  ]);
  return {
    name: me?.name ?? user.name ?? null,
    email: user.email ?? null,
    avatar: me?.avatar ?? null,
    canConnect: mcpEnabled() && me?.aiAccess === true,
    isAdmin: isAdmin(user.email),
    isLead: isLead(me?.memberships ?? []),
    showDailyReports: isDailyReporter(user.email) || isDailyReportRecipient(user.email),
    showMarketing,
  };
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const session = await auth().catch(() => null);
  const nav = session?.user?.id ? await navUser(session.user) : null;

  return (
    <html
      lang="en"
      data-theme="light"
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="flex min-h-dvh flex-col lg:flex-row">
        <SiteNav user={nav} />
        <div
          id="content"
          tabIndex={-1}
          className="flex min-w-0 flex-1 flex-col pb-(--nav-b) outline-none"
        >
          {children}
        </div>
        <Toaster />
      </body>
    </html>
  );
}
