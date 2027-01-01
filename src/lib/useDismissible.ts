"use client";

import { useEffect, type RefObject } from "react";

/**
 * Close a popover/panel on Escape or outside mousedown. Listeners attach only
 * while the panel is open (replaces the per-component outside-click effects).
 *
 * Escape is handled in the capture phase and stopped, so a dropdown inside a
 * modal closes without also closing the modal behind it.
 */
export function useDismissible(
  open: boolean,
  onClose: () => void,
  ref: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    }
    function onDown(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    }
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open, onClose, ref]);
}

/**
 * Give to a pop-up as its `ref`: one that would open past the edge of a narrow
 * screen slides back in. Pop-ups mount when they open, so once is enough.
 */
export function keepOnScreen(el: HTMLElement | null) {
  if (!el) return;
  // From the layout, not from the pop-up's own box: that is still scaled down
  // by the opening animation at this moment.
  const left = (el.offsetParent?.getBoundingClientRect().left ?? 0) + el.offsetLeft;
  const room = document.documentElement.clientWidth - 8;
  const by = left < 8 ? 8 - left : Math.min(0, room - left - el.offsetWidth);
  if (by) el.style.translate = `${by}px`;
}
