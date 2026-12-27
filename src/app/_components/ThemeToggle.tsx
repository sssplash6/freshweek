"use client";

import { useSyncExternalStore } from "react";
import { MoonIcon, SunIcon } from "@/app/dashboard/_components/icons";

type Theme = "light" | "dark";

const STORAGE_KEY = "theme";

// Drawn rather than emoji: emoji render differently per platform and sit off
// the text baseline. Each keeps its own colour, like the symbols in the menu.
const OPTIONS: {
  value: Theme;
  label: string;
  Icon: (props: { className?: string }) => React.ReactElement;
  hue: string;
}[] = [
  { value: "light", label: "Light", Icon: SunIcon, hue: "text-(--color-sym-yellow)" },
  { value: "dark", label: "Dark", Icon: MoonIcon, hue: "text-(--color-sym-violet)" },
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
      className="flex gap-1 rounded-full border border-line p-1"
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
            className={`flex flex-1 items-center justify-center gap-1.5 rounded-full px-2 py-1 text-sm font-medium transition ${
              active
                ? "bg-brand-soft text-brand"
                : "text-muted-fg hover:text-ink"
            }`}
          >
            <o.Icon className={`h-4 w-4 ${o.hue}`} />
            <span>{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}
