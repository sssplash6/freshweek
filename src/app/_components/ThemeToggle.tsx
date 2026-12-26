"use client";

import { useSyncExternalStore } from "react";
import { MoonIcon, SunIcon } from "@/app/dashboard/_components/icons";

type Theme = "light" | "dark";

const STORAGE_KEY = "theme";

// Line icons rather than emoji: emoji render differently per platform, sit off
// the text baseline, and keep their own colour on the selected (navy) half —
// these inherit currentColor, so the active side goes white with its label.
const OPTIONS: {
  value: Theme;
  label: string;
  Icon: (props: { className?: string }) => React.ReactElement;
}[] = [
  { value: "light", label: "Light", Icon: SunIcon },
  { value: "dark", label: "Dark", Icon: MoonIcon },
];

function onThemeChange(notify: () => void) {
  const seen = new MutationObserver(notify);
  seen.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  return () => seen.disconnect();
}

/** Read the theme the pre-paint script already applied to <html>. */
function currentTheme(): Theme {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

/**
 * Light/dark segmented toggle. Flips the `data-theme` attribute on <html>
 * (every color token is overridden under [data-theme="dark"], so the whole
 * app follows) and persists the choice to localStorage. The attribute itself is
 * the state: the root-layout inline script sets it before first paint, and the
 * server's guess ("light") is corrected on hydration. The menu holding this is
 * closed at that point, so nobody sees the correction.
 */
export function ThemeToggle() {
  const theme = useSyncExternalStore<Theme>(onThemeChange, currentTheme, () => "light");

  function apply(next: Theme) {
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Storage can be unavailable (private mode); the in-page switch still works.
    }
  }

  return (
    <div
      role="radiogroup"
      aria-label="Theme"
      className="flex rounded-lg border border-line p-0.5"
    >
      {OPTIONS.map((o) => {
        const active = theme === o.value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => apply(o.value)}
            className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-sm font-medium transition ${
              active
                ? "bg-brand text-white"
                : "text-muted-fg hover:text-ink"
            }`}
          >
            <o.Icon className="h-4 w-4" />
            <span>{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}
