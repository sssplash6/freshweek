import { cache } from "react";
import { HOURS_CARD_COOKIE, liveHoursForUserId } from "@/lib/hoursLive";
import { HoursCard } from "@/shared/hours-live/card";

// One Freshlog read per page load, however many copies of the card render
// (the dashboard places it in the sidebar and inline, CSS showing one).
const liveHours = cache(liveHoursForUserId);

/**
 * The hours-pay card's first figures, read on the server. The dashboard wraps
 * this in <Suspense> so a slow Freshlog never holds up the rest of the page;
 * the card streams in when its read is done, then polls by itself.
 */
export async function HoursWidgetSlot({
  userId,
  hidden,
  className,
}: {
  userId: string;
  hidden: boolean;
  className?: string;
}) {
  const live = await liveHours(userId);
  if (live.state === "none") return null;
  return (
    <HoursCard
      initial={live}
      initialHidden={hidden}
      endpoint="/api/hours/live"
      cookie={HOURS_CARD_COOKIE}
      payroll={{ href: "/payroll", external: false }}
      className={className}
    />
  );
}
