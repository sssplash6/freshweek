"use client";

import Link from "next/link";
import { signOut } from "next-auth/react";
import { ChevronIcon, PencilIcon } from "@/app/dashboard/_components/icons";
import { resolveAvatar } from "@/lib/avatar";
import { NavSymbol } from "./navSymbols";
import { ThemeToggle } from "./ThemeToggle";

export type NavAccount = {
  name: string | null;
  email: string | null;
  avatar: string | null;
  /** The Claude and ChatGPT connector is on, and an admin turned it on for them (lib/mcp). */
  canConnect: boolean;
};

const MENU_ID = "account-menu";

/** The person's animal and first name. Opens the one account menu below. */
export function AccountMenuButton({
  account,
  className,
}: {
  account: NavAccount;
  className: string;
}) {
  const avatar = resolveAvatar(account.avatar, account.email ?? account.name);
  return (
    <button
      type="button"
      popoverTarget={MENU_ID}
      aria-label="Account menu"
      className={`flex shrink-0 items-center justify-center rounded-xl font-medium text-ink transition hover:bg-canvas ${className}`}
    >
      <span
        aria-hidden="true"
        className={`flex h-8 w-8 items-center justify-center rounded-full text-base ${avatar.bg}`}
      >
        {avatar.emoji}
      </span>
      <span className="flex max-w-full items-center gap-0.5">
        <span className="truncate">{account.name?.split(" ")[0] ?? "Student"}</span>
        <ChevronIcon className="h-3 w-3 shrink-0 rotate-90 text-muted-fg" />
      </span>
    </button>
  );
}

/**
 * Name, edit profile, light or dark, the AI apps that are connected, sign out. A native popover: Escape and a
 * click outside close it, and it sits above everything without a z-index.
 */
export function AccountMenu({ account }: { account: NavAccount }) {
  return (
    <div
      id={MENU_ID}
      popover="auto"
      className="pop-in fixed inset-auto right-2 top-15 w-64 rounded-2xl border border-line bg-surface p-1.5 text-ink shadow-lg lg:bottom-3 lg:left-[calc(var(--nav-w)+0.5rem)] lg:right-auto lg:top-auto lg:[--pop-origin:bottom_left]"
    >
      <div className="flex items-start gap-2 px-3 py-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-ink">{account.name ?? "Student"}</p>
          {account.email && <p className="truncate text-xs text-muted-fg">{account.email}</p>}
        </div>
        <Link
          href="/profile"
          onClick={(e) => e.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover()}
          aria-label="Edit profile"
          title="Edit profile"
          className="-mr-1 shrink-0 rounded-full p-1.5 text-muted-fg transition hover:bg-canvas hover:text-brand"
        >
          <PencilIcon className="h-4 w-4" />
        </Link>
      </div>

      <div className="my-1 border-t border-line" />

      <div className="px-3 py-2">
        <p className="mb-2 text-xs font-medium text-muted-fg">
          Appearance
        </p>
        <ThemeToggle />
      </div>

      <div className="my-1 border-t border-line" />

      {account.canConnect && (
        <Link
          href="/connect"
          onClick={(e) => e.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover()}
          className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm font-medium text-ink transition hover:bg-canvas"
        >
          <NavSymbol name="connect" hue="grey" className="h-5 w-5" />
          Claude and ChatGPT
        </Link>
      )}

      <button
        type="button"
        onClick={() => signOut({ redirectTo: "/signin" })}
        className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm font-medium text-ink transition hover:bg-canvas"
      >
        <NavSymbol name="signout" hue="grey" className="h-5 w-5" />
        Sign out
      </button>
    </div>
  );
}
