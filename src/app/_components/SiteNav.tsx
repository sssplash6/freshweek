"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { AccountMenu, AccountMenuButton, type NavAccount } from "./AccountMenu";
import { NavSymbol, Shield, type SymbolName } from "./navSymbols";

export type NavUser = NavAccount & {
  isAdmin: boolean;
  /** Leads at least one department: unlocks the department panel. */
  isLead: boolean;
  /** Writes or reads daily reports (lib/dailyReports). */
  showDailyReports: boolean;
  /** May open the content plan (lib/marketingAccess isMarketingUser). */
  showMarketing: boolean;
};

type NavLink = {
  href: string;
  label: string;
  symbol: SymbolName;
  hue: string;
  /** Who gets the link. Left out: everyone. */
  when?: (u: NavUser) => boolean;
};

const LINKS: NavLink[] = [
  { href: "/dashboard", label: "Dashboard", symbol: "dashboard", hue: "blue" },
  { href: "/daily-reports", label: "Daily reports", symbol: "daily", hue: "orange", when: (u) => u.showDailyReports },
  { href: "/marketing", label: "Content plan", symbol: "content", hue: "pink", when: (u) => u.showMarketing },
  { href: "/guidelines", label: "Guidelines", symbol: "guidelines", hue: "teal" },
  { href: "/penalties", label: "Penalties", symbol: "penalties", hue: "red" },
  { href: "/payroll", label: "Payroll", symbol: "payroll", hue: "green" },
  { href: "/team", label: "Team", symbol: "team", hue: "violet" },
  { href: "/meetings", label: "Meetings", symbol: "meetings", hue: "blue" },
  { href: "/notifications", label: "Notifications", symbol: "notifications", hue: "yellow" },
  { href: "/department", label: "My department", symbol: "department", hue: "pink", when: (u) => u.isLead },
  { href: "/admin", label: "Admin panel", symbol: "admin", hue: "teal", when: (u) => u.isAdmin },
];

// The four that stay in reach of a thumb; the rest sit under More. The first
// four of these the person actually has, so a daily reporter gets that tab.
const TAB_ORDER = ["/dashboard", "/daily-reports", "/payroll", "/meetings", "/penalties"];

// The bare sign-in and sign-up screens: nowhere to go yet.
const HIDDEN = new Set(["/", "/signin", "/onboarding", "/pending"]);

const hueVar = (hue: string) => ({ "--c": `var(--color-sym-${hue})` }) as React.CSSProperties;

/**
 * The menu, on every signed-in page: a narrow strip of symbols down the left on
 * a computer, a top bar and bottom tabs below `lg`. Which links a person gets
 * is decided in the root layout with the same checks the pages run; this only
 * draws the answer.
 */
export function SiteNav({ user }: { user: NavUser | null }) {
  const pathname = usePathname();
  if (!user || HIDDEN.has(pathname)) return null;

  const links = LINKS.filter((l) => !l.when || l.when(user));
  const isActive = (href: string) =>
    pathname === href ||
    pathname.startsWith(`${href}/`) ||
    // Departments is managed from the admin panel and has no link of its own.
    (href === "/admin" && pathname === "/departments");

  const tabs = TAB_ORDER.flatMap((h) => links.filter((l) => l.href === h)).slice(0, 4);
  const rest = links.filter((l) => !tabs.includes(l));
  const moreActive = rest.some((l) => isActive(l.href));

  return (
    <div data-sitenav className="contents">
      <a
        href="#content"
        className="sr-only z-50 rounded-full bg-brand px-4 py-2 text-sm font-semibold text-white focus:not-sr-only focus:fixed focus:left-2 focus:top-2"
      >
        Skip to content
      </a>

      {/* Computer: the strip */}
      <aside className="sticky top-0 z-30 hidden h-dvh w-(--nav-w) shrink-0 flex-col items-center border-r border-line bg-surface pb-3 pt-4 lg:flex">
        <Link
          href="/dashboard"
          className="flex flex-col items-center gap-1 text-sm font-bold leading-4 tracking-tight text-logo"
        >
          <Shield className="h-8 w-auto" />
          freshweek
        </Link>
        <nav
          aria-label="Main"
          className="mt-3 flex min-h-0 w-full flex-1 flex-col items-center gap-0.5 overflow-y-auto py-0.5 [scrollbar-width:none]"
        >
          {links.map((l) => (
            <NavItem key={l.href} link={l} active={isActive(l.href)} className="min-h-13 w-22" />
          ))}
        </nav>
        <AccountMenuButton
          account={user}
          className="mt-2 w-22 flex-col gap-0.5 py-1.5 text-center text-[0.75rem]"
        />
      </aside>

      {/* Phone and tablet: a bar on top, tabs at the bottom */}
      <header className="sticky top-0 z-30 flex min-h-14 items-center justify-between border-b border-line bg-surface pl-4 pr-2 lg:hidden">
        <Link
          href="/dashboard"
          className="flex min-h-11 items-center gap-2 text-lg font-bold tracking-tight text-logo"
        >
          <Shield className="h-6 w-auto" />
          freshweek
        </Link>
        <AccountMenuButton account={user} className="min-h-11 gap-1.5 px-2.5 text-sm" />
      </header>
      <nav
        aria-label="Main"
        className="fixed inset-x-0 bottom-0 z-30 flex border-t border-line bg-surface px-1 pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        {tabs.map((l) => (
          <NavItem key={l.href} link={l} active={isActive(l.href)} className="my-1 min-h-13 flex-1" />
        ))}
        <button
          type="button"
          popoverTarget="nav-more"
          style={hueVar("grey")}
          className={`${ITEM} my-1 min-h-13 flex-1 ${moreActive ? ACTIVE : IDLE}`}
        >
          <span className="text-(--c)">
            <NavSymbol name="more" />
          </span>
          More
        </button>
      </nav>

      <div
        id="nav-more"
        popover="auto"
        onClick={(e) => {
          if ((e.target as Element).closest("a")) e.currentTarget.hidePopover();
        }}
        className="pop-in fixed inset-auto bottom-[calc(var(--nav-b)+0.5rem)] right-2 w-64 rounded-2xl border border-line bg-surface p-2 text-ink shadow-xl [--pop-origin:bottom_right] lg:hidden"
      >
        {rest.map((l) => (
          <Link
            key={l.href}
            href={l.href}
            aria-current={isActive(l.href) ? "page" : undefined}
            style={hueVar(l.hue)}
            className={`flex min-h-11 items-center gap-3 rounded-lg px-3 text-sm font-medium transition ${
              isActive(l.href) ? ACTIVE : "hover:bg-canvas"
            }`}
          >
            <span className="text-(--c)">
              <NavSymbol name={l.symbol} />
            </span>
            {l.label}
          </Link>
        ))}
      </div>

      <AccountMenu account={user} />
    </div>
  );
}

const ITEM =
  "flex shrink-0 flex-col items-center justify-center gap-0.5 rounded-xl text-center text-[0.75rem] leading-4 tracking-tight whitespace-nowrap transition";
const ACTIVE = "bg-[color-mix(in_srgb,var(--c)_14%,var(--color-surface))] font-medium text-ink";
const IDLE = "text-muted-fg hover:bg-canvas hover:text-ink";

function NavItem({ link: l, active, className }: { link: NavLink; active: boolean; className: string }) {
  return (
    <Link
      href={l.href}
      aria-current={active ? "page" : undefined}
      style={hueVar(l.hue)}
      className={`${ITEM} ${className} ${active ? ACTIVE : IDLE}`}
    >
      <span className="text-(--c)">
        <NavSymbol name={l.symbol} />
      </span>
      {l.label}
    </Link>
  );
}
