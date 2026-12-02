"use client";

// THE LIVE HOURS-PAY CARD — shared with the other repo byte for byte; see the
// header of ./view.ts before changing anything here.
//
// A mentor's pay by the hour, live, as a navy "pay card": this month's
// sessions priced as they are logged, the month's earnings as a line to slide
// along day by day, where the money stands (not filed, filed, paid), and what
// the next pay request would carry. Sessions a student missed are not paid for
// now: the card says their time on a line of its own and puts it in no figure
// of hours or money (see ./view.ts). The page hands it a first `LiveHours`;
// after that it polls `endpoint` every minute while the tab is visible.
// Figures roll to new values rather than jump, so a session landing
// mid-glance is noticed.
//
// It lays itself out by its own width (container queries), not the window's:
// a narrow column gets one stack, a wide one puts the chart beside the
// figures. Its look comes from ./card.css, imported by each app's globals.
//
// A page may render it more than once (FreshWeek: sidebar from lg up, inline
// below it, CSS picking one), so — like FreshWeek's Notepad — its state lives
// in this module rather than in any one copy: one poll serves all of them,
// and hiding one hides the rest.

import Link from "next/link";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  dayName,
  formatCents,
  formatDollars,
  formatMinutes,
  formatRate,
  lineEnd,
  longDay,
  monthKeys,
  monthName,
  monthView,
  parseLiveHours,
  rateOnDay,
  runningTotals,
  type LiveDay,
  type LiveHours,
  type LiveHoursData,
  type LiveMonth,
  type LiveSession,
  type LiveSessionStatus,
} from "./view";

export type HoursCardProps = {
  /** The page's own read, rendered first. */
  initial: LiveHours;
  /** The viewer hid the card last time (read from `cookie` by the page). */
  initialHidden: boolean;
  /** Same-origin URL answering the signed-in viewer's `LiveHours` as JSON. */
  endpoint: string;
  /** Cookie that remembers "hidden", per browser. */
  cookie: string;
  /** Where the pay request is filed. External opens in a new tab. */
  payroll: { href: string; external: boolean };
  className?: string;
};

const POLL_MS = 60_000;
/** Focus or a tab switch refreshes, but not more often than this. */
const MIN_GAP_MS = 15_000;

type Snap = {
  live: LiveHours;
  /** The last good figures; kept through a failed refresh. */
  data: LiveHoursData | null;
  hidden: boolean;
  refreshing: boolean;
  /** The last refresh didn't get through. */
  failed: boolean;
};

let shared: Snap | null = null;
let config: { endpoint: string; cookie: string } | null = null;
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
function update(patch: Partial<Snap>) {
  if (!shared) return;
  shared = { ...shared, ...patch };
  listeners.forEach((l) => l());
}

let mounted = 0;
let inflight = false;
let lastFetch = 0;
let stopPolling: (() => void) | null = null;

async function refresh(force = false) {
  if (!shared || !config || inflight) return;
  if (!force && Date.now() - lastFetch < MIN_GAP_MS) return;
  inflight = true;
  lastFetch = Date.now();
  update({ refreshing: true });
  try {
    const res = await fetch(config.endpoint, {
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const live = parseLiveHours(await res.json());
    if (live.state === "ok") {
      update({ live, data: live.data, refreshing: false, failed: false });
    } else if (live.state === "unavailable") {
      // Keep showing the last figures; just say they're not fresh.
      update({ refreshing: false, failed: true });
    } else {
      update({ live, data: null, refreshing: false, failed: false });
    }
  } catch {
    update({ refreshing: false, failed: true });
  } finally {
    inflight = false;
  }
}

function shouldPoll(): boolean {
  return (
    !!shared &&
    !shared.hidden &&
    shared.live.state !== "none" &&
    document.visibilityState === "visible"
  );
}

function startPolling() {
  const tick = () => {
    if (shouldPoll()) void refresh(true);
  };
  const wake = () => {
    if (shouldPoll()) void refresh();
  };
  const timer = setInterval(tick, POLL_MS);
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("focus", wake);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", wake);
    window.removeEventListener("focus", wake);
  };
}

function setHidden(hidden: boolean) {
  update({ hidden });
  try {
    if (config) {
      document.cookie = hidden
        ? `${config.cookie}=hidden; path=/; max-age=31536000; samesite=lax`
        : `${config.cookie}=; path=/; max-age=0; samesite=lax`;
    }
  } catch {
    // A blocked cookie only means it opens again next visit.
  }
  if (!hidden) void refresh();
}

// ----- The card -----

export function HoursCard({
  initial,
  initialHidden,
  endpoint,
  cookie,
  payroll,
  className = "",
}: HoursCardProps) {
  const first = useMemo<Snap>(
    () => ({
      live: initial,
      data: initial.state === "ok" ? initial.data : null,
      hidden: initialHidden,
      refreshing: false,
      failed: false,
    }),
    [initial, initialHidden],
  );
  const snap = useSyncExternalStore(
    subscribe,
    () => shared ?? first,
    () => first,
  );

  useEffect(() => {
    config = { endpoint, cookie };
    // The page's own read is the freshest there is on mount (a client
    // navigation back to the page brings a new one).
    if (
      !shared ||
      (first.data && (!shared.data || first.data.generatedAt > shared.data.generatedAt))
    ) {
      shared = first;
      listeners.forEach((l) => l());
    }
    mounted += 1;
    if (mounted === 1) {
      lastFetch = Date.now();
      stopPolling = startPolling();
    }
    return () => {
      mounted -= 1;
      if (mounted === 0) {
        stopPolling?.();
        stopPolling = null;
      }
    };
  }, [first, endpoint, cookie]);

  if (snap.live.state === "none") return null;
  // The very first read failed: whether this person is paid by the hour at
  // all is unknown, so say nothing until a poll finds out.
  if (!snap.data && snap.live.state !== "blocked") return null;

  if (snap.hidden) {
    return (
      <div className={className}>
        <div className="paycard flex items-center justify-between gap-3 rounded-2xl px-4 py-2.5">
          <span className="flex min-w-0 items-center gap-2.5 text-sm font-medium">
            <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-paycard-paid" />
            Hours pay
            <span aria-hidden="true" className="tracking-[0.2em] text-paycard-ink/35">
              $•••
            </span>
          </span>
          <button
            type="button"
            onClick={() => setHidden(false)}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-paycard-ink/10 px-2.5 py-1 text-xs font-semibold text-paycard-ink transition hover:bg-paycard-ink/20"
          >
            <EyeIcon className="h-4 w-4" />
            Show
          </button>
        </div>
      </div>
    );
  }

  if (snap.live.state === "blocked") {
    return (
      <div className={className}>
        <PayCard>
          <CardHeader badge={<Badge tone="warn">Hours pay</Badge>} />
          <p className="mt-3 max-w-prose text-xs leading-relaxed text-paycard-warn-soft">
            {snap.live.message}
          </p>
        </PayCard>
      </div>
    );
  }

  return (
    <div className={className}>
      <LiveCard
        data={snap.data!}
        refreshing={snap.refreshing}
        failed={snap.failed}
        payroll={payroll}
      />
    </div>
  );
}

function PayCard({ children }: { children: ReactNode }) {
  return (
    <section aria-label="Hours pay" className="paycard @container rounded-2xl p-4 sm:p-5">
      {children}
    </section>
  );
}

function Badge({ tone, children }: { tone: "live" | "warn" | "soon"; children: ReactNode }) {
  const dot =
    tone === "live" ? "bg-paycard-paid" : tone === "warn" ? "bg-paycard-warn" : "bg-paycard-accent";
  const text =
    tone === "live" ? "text-paycard-paid-ink" : tone === "warn" ? "text-paycard-warn-ink" : "text-paycard-accent";
  return (
    <span className="flex items-center gap-1.5 text-paycard-micro font-semibold uppercase tracking-[0.14em]">
      <span className="relative flex h-2 w-2" aria-hidden="true">
        {tone === "live" && (
          <span className="absolute inset-0 animate-[ping_2.4s_cubic-bezier(0,0,0.2,1)_infinite] rounded-full bg-paycard-paid/70" />
        )}
        <span className={`relative h-2 w-2 rounded-full ${dot}`} />
      </span>
      <span className={text}>{children}</span>
    </span>
  );
}

function CardHeader({ badge, nav }: { badge: ReactNode; nav?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2">
      {badge}
      <div className="-mr-1 flex shrink-0 items-center gap-0.5">
        {nav}
        <button
          type="button"
          onClick={() => setHidden(true)}
          aria-label="Hide hours pay"
          title="Hide"
          className="rounded-md p-1 text-paycard-ink/55 transition hover:bg-paycard-ink/10 hover:text-paycard-ink"
        >
          <EyeOffIcon className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

// ----- Rolling figures -----

const DIGITS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];

/** One digit on a strip of 0–9; a new value rolls the strip to it. */
function Digit({ d, delay }: { d: number; delay: number }) {
  return (
    <span className="inline-block h-[1.1em] overflow-hidden">
      <span
        className="block transition-transform duration-500 ease-paycard"
        style={{ transform: `translateY(-${d * 10}%)`, transitionDelay: `${delay}ms` }}
      >
        {DIGITS.map((n) => (
          <span key={n} className="block h-[1.1em] leading-[1.1em]">
            {n}
          </span>
        ))}
      </span>
    </span>
  );
}

/**
 * Text whose digits roll like an odometer when it changes — a new session
 * landing, a month switched, a day scrubbed to. Digits are keyed from the
 * right, so "$99" → "$100" rolls the units and tens and adds the hundreds.
 */
function Rolling({ text }: { text: string }) {
  const chars = [...text];
  return (
    <span className="inline-flex tabular-nums" aria-hidden="true">
      {chars.map((c, i) => {
        const fromRight = chars.length - i;
        return /\d/.test(c) ? (
          <Digit key={`d${fromRight}`} d={Number(c)} delay={fromRight * 18} />
        ) : (
          <span key={`c${fromRight}${c}`} className="inline-block h-[1.1em] leading-[1.1em]">
            {c}
          </span>
        );
      })}
    </span>
  );
}

/** A money figure, big, with its cents quieter: "$362" + ".50". */
function Amount({ minuteCents, label }: { minuteCents: number; label: string }) {
  const text = formatCents(minuteCents / 60);
  const dot = text.lastIndexOf(".");
  return (
    <p className="flex items-baseline text-paycard-hero font-semibold leading-none tracking-tight">
      <span className="sr-only">{`${label}: ${text}`}</span>
      <Rolling text={text.slice(0, dot)} />
      <span className="text-paycard-hero-sm text-paycard-ink/50">
        <Rolling text={text.slice(dot)} />
      </span>
    </p>
  );
}

// ----- The month -----

function LiveCard({
  data,
  refreshing,
  failed,
  payroll,
}: {
  data: LiveHoursData;
  refreshing: boolean;
  failed: boolean;
  payroll: HoursCardProps["payroll"];
}) {
  const todayYear = Number(data.today.slice(0, 4));
  const months = useMemo(
    () => monthKeys(data.startsOn, data.today),
    [data.startsOn, data.today],
  );
  const [picked, setPicked] = useState<string | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const latest = months.length > 0 ? months[months.length - 1] : null;
  const key = picked && months.includes(picked) ? picked : latest;
  const at = key ? months.indexOf(key) : -1;
  const view = useMemo(() => (key ? monthView(data, key) : null), [data, key]);

  const badge = <Badge tone={failed ? "warn" : "live"}>{failed ? "Offline" : "Live"}</Badge>;

  // Hourly pay hasn't started for them yet.
  if (!view) {
    const rate = rateOnDay(data.rates, data.startsOn);
    const days = Math.round(
      (Date.parse(`${data.startsOn}T00:00:00Z`) - Date.parse(`${data.today}T00:00:00Z`)) / 86_400_000,
    );
    return (
      <PayCard>
        <CardHeader badge={<Badge tone="soon">Soon</Badge>} />
        <p className="mt-4 text-paycard-label font-medium text-paycard-ink/60">Hourly pay starts</p>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="text-3xl font-semibold tracking-tight">{longDay(data.startsOn)}</p>
          <span className="rounded-full bg-paycard-accent/10 px-2 py-0.5 text-paycard-label font-semibold text-paycard-accent ring-1 ring-inset ring-paycard-accent/45">
            {days === 1 ? "Tomorrow" : `In ${days} days`}
          </span>
        </div>
        <p className="mt-3 max-w-prose text-xs leading-relaxed text-paycard-ink/65">
          From then, every session you log in Freshlog adds up here as it
          happens{rate != null && rate > 0 ? <>, at {formatRate(rate)}</> : null}.
          It becomes your base salary when you file.
        </p>
        <Footer data={data} refreshing={refreshing} failed={failed} next={null} payroll={payroll} />
      </PayCard>
    );
  }

  const goMonth = (k: string) => {
    setPicked(k);
    setCursor(null);
    setSelected(null);
  };
  const nav =
    months.length > 1 ? (
      <span className="mr-1 flex items-center">
        <button
          type="button"
          onClick={() => goMonth(months[at - 1])}
          disabled={at <= 0}
          aria-label="Previous month"
          className="rounded-md p-1 text-paycard-ink/60 transition hover:bg-paycard-ink/10 hover:text-paycard-ink disabled:opacity-25 disabled:hover:bg-transparent"
        >
          <ChevronIcon className="h-3.5 w-3.5 rotate-180" />
        </button>
        <span className="min-w-[2.25rem] text-center text-xs font-semibold" aria-live="polite">
          {monthName(view.key).slice(0, 3)}
        </span>
        <button
          type="button"
          onClick={() => goMonth(months[at + 1])}
          disabled={at >= months.length - 1}
          aria-label="Next month"
          className="rounded-md p-1 text-paycard-ink/60 transition hover:bg-paycard-ink/10 hover:text-paycard-ink disabled:opacity-25 disabled:hover:bg-transparent"
        >
          <ChevronIcon className="h-3.5 w-3.5" />
        </button>
      </span>
    ) : null;

  return (
    <PayCard>
      <CardHeader badge={badge} nav={nav} />
      <MonthBody
        view={view}
        data={data}
        todayYear={todayYear}
        isLatest={view.key === latest}
        cursor={cursor}
        selected={selected}
        onCursor={setCursor}
        onPick={(i) => {
          setSelected((cur) => (cur === i ? null : i));
          setCursor(null);
        }}
        footer={
          <Footer
            data={data}
            refreshing={refreshing}
            failed={failed}
            next={view.key === latest ? data.next : null}
            payroll={payroll}
          />
        }
      />
    </PayCard>
  );
}

/**
 * One stack in a narrow card (figures, chart, details, footer). A wide one is
 * a compact strip instead: figures, a short chart and the pay request side by
 * side, and where the money stands on one line beneath — it sits at the top
 * of a page full of other things, and a full-width card as tall as the
 * narrow one was far too much of it.
 */
const MONTH_GRID =
  "grid [grid-template-areas:'hero'_'chart'_'below'_'foot'] " +
  "@2xl:grid-cols-[auto_minmax(0,1fr)_minmax(0,14rem)] @2xl:items-end @2xl:gap-x-8 " +
  "@2xl:[grid-template-areas:'hero_chart_foot'_'below_below_below']";

function MonthBody({
  view,
  data,
  todayYear,
  isLatest,
  cursor,
  selected,
  onCursor,
  onPick,
  footer,
}: {
  view: LiveMonth;
  data: LiveHoursData;
  todayYear: number;
  isLatest: boolean;
  cursor: number | null;
  selected: number | null;
  onCursor: (i: number | null) => void;
  onPick: (i: number) => void;
  footer: ReactNode;
}) {
  const totals = useMemo(() => runningTotals(view), [view]);
  const end = lineEnd(view);
  const name = monthName(view.key, todayYear);
  const today = view.days.find((d) => d.today) ?? null;

  // Sliding along the chart turns the big figure into "earned by that day".
  const scrub = cursor !== null ? view.days[cursor] : null;
  const shown =
    cursor === null ? view.minuteCents : end < 0 ? 0 : totals[Math.min(cursor, end)];
  const label = scrub
    ? `By ${dayName(scrub.date)}`
    : isLatest && today
      ? `${name} so far`
      : `Earned in ${name}`;

  const rate =
    view.rates.length === 1
      ? formatRate(view.rates[0])
      : view.rates.length > 1
        ? `${formatRate(view.rates[0]).replace("/h", "")}–${formatRate(view.rates[view.rates.length - 1]).replace("$", "")}`
        : null;

  const focus = cursor ?? selected;
  const focusDay = focus !== null ? view.days[focus] : null;

  return (
    <div className={MONTH_GRID}>
      <div className="[grid-area:hero]">
        <p className="mt-4 text-paycard-label font-medium text-paycard-ink/60 @2xl:mt-2">{label}</p>
        <div className="mt-1.5 flex flex-wrap items-end justify-between gap-x-2 gap-y-1 @2xl:flex-nowrap @2xl:justify-start @2xl:gap-x-3">
          <Amount minuteCents={shown} label={label} />
          {!scrub && today && today.minuteCents > 0 && (
            <span className="mb-1 rounded-full bg-paycard-accent/10 px-2 py-0.5 text-paycard-label font-semibold tabular-nums text-paycard-accent ring-1 ring-inset ring-paycard-accent/45">
              +{formatCents(today.minuteCents / 60)} today
            </span>
          )}
        </div>
        <p className="mt-2 text-xs text-paycard-ink/60">
          {scrub ? (
            scrub.minutes > 0 ? (
              <>
                <span className="font-semibold text-paycard-accent">
                  +{formatCents(scrub.minuteCents / 60)}
                </span>{" "}
                that day · {formatMinutes(scrub.minutes)}
              </>
            ) : scrub.missedMinutes > 0 ? (
              "Nothing paid that day"
            ) : scrub.beforeStart ? (
              "Before hourly pay started"
            ) : scrub.future ? (
              "Still to come"
            ) : (
              "Nothing logged that day"
            )
          ) : (
            <>
              {view.minutes > 0 ? formatMinutes(view.minutes) : "No hours yet"}
              {view.sessionCount > 0 && (
                <> · {view.sessionCount} session{view.sessionCount === 1 ? "" : "s"}</>
              )}
              {rate && <> · {rate}</>}
            </>
          )}
        </p>
        {/* Missed time on a line of its own, never in the hours above it. */}
        {(scrub ? scrub.missedMinutes : view.missedMinutes) > 0 && (
          <p className="mt-1 text-xs text-paycard-ink/60">
            <span className="font-semibold text-paycard-warn-ink">
              {formatMinutes(scrub ? scrub.missedMinutes : view.missedMinutes)} missed
            </span>
            {!scrub && (
              <> · {view.missedCount} session{view.missedCount === 1 ? "" : "s"}</>
            )}{" "}
            · not paid
          </p>
        )}
      </div>

      <div className="[grid-area:chart]">
        <PayChart
          view={view}
          totals={totals}
          end={end}
          focus={focus}
          onCursor={onCursor}
          onPick={onPick}
        />
      </div>

      <div className="mt-4 [grid-area:below] @2xl:mt-3">
        {focusDay ? (
          <DayPanel day={focusDay} startsOn={data.startsOn} />
        ) : (
          <StatusSplit view={view} name={name} />
        )}
      </div>

      <div className="[grid-area:foot]">{footer}</div>
    </div>
  );
}

// ----- The chart -----

const PAD_T = 10; // room for the "now" halo at the top
const PAD_B = 3;

/**
 * The month as a line: money earned so far, day by day, over faint bars for
 * each day's sessions. No projection to the month's end: mentors mostly work
 * a set number of hours, so a straight-line pace would only mislead. Point,
 * drag or arrow along it to read any day; click or tap to pin one.
 */
function PayChart({
  view,
  totals,
  end,
  focus,
  onCursor,
  onPick,
}: {
  view: LiveMonth;
  totals: number[];
  end: number;
  focus: number | null;
  onCursor: (i: number | null) => void;
  onPick: (i: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [{ w, h }, setSize] = useState({ w: 0, h: 0 });
  const id = useId();
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0].contentRect;
      setSize({ w: r.width, h: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Its height is the box's (92px in a stack, shorter in the wide strip).
  const CH = h || 92;
  const n = view.days.length;
  const total = end >= 0 ? totals[end] : 0;
  const top = Math.max(total, 1);
  const base = CH - PAD_B;
  const x = (i: number) => ((i + 0.5) / n) * w;
  const y = (v: number) => base - (v / top) * (base - PAD_T);
  const dayMax = Math.max(1, ...view.days.map((d) => d.minuteCents));
  const barW = Math.max(2, (w / n) * 0.5);
  // Each day's bar is texture under the line, never taller than it reads.
  const barH = (v: number) => Math.max(2, (v / dayMax) * (base - PAD_T) * 0.26);

  const points: [number, number][] = [[0, base]];
  for (let i = 0; i <= end; i++) points.push([x(i), y(totals[i])]);
  const line = points.map(([px, py], k) => `${k ? "L" : "M"}${px.toFixed(1)},${py.toFixed(1)}`).join(" ");
  const area = end >= 0 ? `${line} L${x(end).toFixed(1)},${base} L0,${base} Z` : "";

  const indexAt = (clientX: number) => {
    const r = box.current!.getBoundingClientRect();
    return Math.min(n - 1, Math.max(0, Math.floor(((clientX - r.left) / r.width) * n)));
  };
  const anchor = focus ?? (end >= 0 ? end : 0);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const move: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: -1, ArrowUp: 1 };
    if (e.key in move) {
      e.preventDefault();
      onCursor(Math.min(n - 1, Math.max(0, anchor + move[e.key])));
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      onCursor(e.key === "Home" ? 0 : n - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onPick(anchor);
    } else if (e.key === "Escape") {
      onCursor(null);
    }
  };
  const valueText = (i: number) => {
    const d = view.days[i];
    const by = end < 0 ? 0 : totals[Math.min(i, end)];
    return `${dayName(d.date)}: ${d.minutes > 0 ? `${formatCents(d.minuteCents / 60)} that day, ` : ""}${formatCents(by / 60)} by then`;
  };
  const short = (ymd: string) => dayName(ymd).replace(/^\w+, /, "");

  return (
    <div className="relative mt-4 @2xl:mt-0">
      <div
        ref={box}
        role="slider"
        tabIndex={0}
        aria-label={`Earnings through ${monthName(view.key)}`}
        aria-valuemin={1}
        aria-valuemax={n}
        aria-valuenow={anchor + 1}
        aria-valuetext={valueText(anchor)}
        onPointerDown={(e) => onCursor(indexAt(e.clientX))}
        onPointerMove={(e) => onCursor(indexAt(e.clientX))}
        onPointerLeave={() => onCursor(null)}
        onClick={(e) => onPick(indexAt(e.clientX))}
        onKeyDown={onKeyDown}
        onBlur={() => onCursor(null)}
        className="relative h-[92px] cursor-crosshair touch-pan-y select-none rounded-md focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-paycard-ink/70 @2xl:h-[64px]"
      >
        {w > 0 && h > 0 && (
          <svg width={w} height={CH} className="block overflow-visible" aria-hidden="true">
            <defs>
              <linearGradient id={`${id}-fill`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--color-paycard-accent)" stopOpacity="0.42" />
                <stop offset="100%" stopColor="var(--color-paycard-accent)" stopOpacity="0" />
              </linearGradient>
            </defs>
            <line
              x1={0}
              x2={w}
              y1={base + 0.5}
              y2={base + 0.5}
              stroke="rgba(255,255,255,0.14)"
              strokeDasharray="2 3"
            />
            {view.days.map((d, i) =>
              d.minuteCents > 0 ? (
                <rect
                  key={d.date}
                  x={x(i) - barW / 2}
                  y={base - barH(d.minuteCents)}
                  width={barW}
                  height={barH(d.minuteCents)}
                  rx={1}
                  className="transition-[fill] duration-150"
                  fill={i === focus ? "var(--color-paycard-accent)" : "rgba(255,255,255,0.13)"}
                />
              ) : null,
            )}
            {end >= 0 && (
              <g key={view.key}>
                <path d={area} fill={`url(#${id}-fill)`} className="paycard-fade" />
                <path
                  d={line}
                  pathLength={1}
                  fill="none"
                  stroke="var(--color-paycard-accent)"
                  strokeWidth={2.25}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  className="paycard-draw"
                />
              </g>
            )}
            {focus === null && end >= 0 && view.days.some((d) => d.today) && (
              <g>
                {/* "Now": a halo that keeps pulsing while the card is live. */}
                <circle
                  cx={x(end)}
                  cy={y(total)}
                  r={4}
                  fill="none"
                  stroke="var(--color-paycard-accent)"
                  strokeWidth={1.5}
                  className="animate-[ping_2.4s_cubic-bezier(0,0,0.2,1)_infinite]"
                  style={{ transformBox: "fill-box", transformOrigin: "center" }}
                />
                <circle
                  cx={x(end)}
                  cy={y(total)}
                  r={3.75}
                  fill="var(--color-paycard-accent)"
                  stroke="var(--color-paycard)"
                  strokeWidth={1.5}
                />
              </g>
            )}
            {focus !== null && (
              <g>
                <line
                  x1={x(focus)}
                  x2={x(focus)}
                  y1={PAD_T - 4}
                  y2={base}
                  stroke="rgba(255,255,255,0.4)"
                  strokeWidth={1}
                />
                {focus <= end && (
                  <circle
                    cx={x(focus)}
                    cy={y(totals[focus])}
                    r={4}
                    fill="#fff"
                    stroke="var(--color-paycard-accent)"
                    strokeWidth={2}
                  />
                )}
              </g>
            )}
          </svg>
        )}
      </div>
      <div className="mt-2 flex justify-between text-paycard-micro tabular-nums text-paycard-ink/45 @2xl:mt-1">
        <span>{short(view.days[0].date)}</span>
        <span>{short(view.days[n - 1].date)}</span>
      </div>
    </div>
  );
}

// ----- Below the chart -----

const STATUS_LABEL: Record<LiveSessionStatus, string> = {
  paid: "Paid",
  filed: "Filed",
  open: "Not filed yet",
  typed: "Typed salary",
  missed: "Missed, not paid",
};
const STATUS_DOT: Record<LiveSessionStatus, string> = {
  paid: "bg-paycard-paid",
  filed: "bg-paycard-filed",
  open: "bg-paycard-accent",
  typed: "bg-paycard-ink/30",
  missed: "bg-paycard-warn",
};
const STATUS_TEXT: Record<LiveSessionStatus, string> = {
  paid: "text-paycard-paid-ink",
  filed: "text-paycard-filed",
  open: "text-paycard-accent",
  typed: "text-paycard-ink/50",
  missed: "text-paycard-warn-ink",
};

/**
 * Where the month's money stands: a split bar, then the figures. Missed time
 * is the last row and is time, not money: it is in no part of the bar.
 */
function StatusSplit({ view, name }: { view: LiveMonth; name: string }) {
  if (view.sessionCount === 0 && view.missedCount === 0) {
    return (
      <p className="max-w-prose text-xs leading-relaxed text-paycard-ink/60">
        Nothing logged in {name} yet. Sessions you log in Freshlog show up
        here within a minute.
      </p>
    );
  }
  const parts = (
    [
      ["open", view.byStatus.open],
      ["filed", view.byStatus.filed],
      ["paid", view.byStatus.paid],
    ] as const
  ).filter(([, v]) => v > 0);
  const sum = parts.reduce((s, [, v]) => s + v, 0);
  return (
    <div>
      {parts.length > 0 && (
        <div className="flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-paycard-ink/10 @2xl:hidden">
          {parts.map(([status, v]) => (
            <span
              key={status}
              className={`${STATUS_DOT[status]} rounded-full transition-[width] duration-500 ease-paycard`}
              style={{ width: `${(v / sum) * 100}%` }}
            />
          ))}
        </div>
      )}
      <ul className="mt-2.5 flex flex-col gap-1 @2xl:mt-0 @2xl:flex-row @2xl:flex-wrap @2xl:gap-x-6">
        {parts.map(([status, v]) => (
          <li key={status} className="flex items-center justify-between gap-2 text-xs @2xl:justify-start">
            <span className="flex items-center gap-2 text-paycard-ink/70">
              <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT[status]}`} />
              {STATUS_LABEL[status]}
            </span>
            <span className="font-semibold tabular-nums">{formatCents(v / 60)}</span>
          </li>
        ))}
        {view.missedMinutes > 0 && (
          <li className="flex items-center justify-between gap-2 text-xs @2xl:justify-start">
            <span className="flex items-center gap-2 text-paycard-ink/70">
              <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT.missed}`} />
              {STATUS_LABEL.missed}
            </span>
            <span className="font-semibold tabular-nums">{formatMinutes(view.missedMinutes)}</span>
          </li>
        )}
      </ul>
      <p className="mt-2.5 text-paycard-label text-paycard-ink/45 @2xl:hidden">Slide along the chart to see any day.</p>
    </div>
  );
}

function DayPanel({ day, startsOn }: { day: LiveDay; startsOn: string }) {
  return (
    <div className="rounded-xl bg-paycard-ink/[0.06] px-3 py-2.5 ring-1 ring-inset ring-paycard-ink/[0.06]">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-xs font-semibold">{dayName(day.date)}</p>
        {day.minutes > 0 && (
          <p className="shrink-0 text-xs font-semibold tabular-nums text-paycard-ink/80">
            {formatMinutes(day.minutes)} · {formatCents(day.minuteCents / 60)}
          </p>
        )}
      </div>
      {day.sessions.length === 0 ? (
        <p className="mt-1 text-xs text-paycard-ink/55">
          {day.beforeStart
            ? `Before hourly pay started (${longDay(startsOn)}).`
            : day.future
              ? "Still to come."
              : "Nothing logged."}
        </p>
      ) : (
        <ul className="mt-1.5 @2xl:grid @2xl:grid-cols-2 @2xl:gap-x-8">
          {day.sessions.map((s) => (
            <SessionRow key={s.id} s={s} />
          ))}
        </ul>
      )}
    </div>
  );
}

function SessionRow({ s }: { s: LiveSession }) {
  // A missed session says so as its status; "no-show" beside it would say it twice.
  const missed = s.status === "missed";
  const flags = [s.noShow && !missed && "no-show", s.extra && "extra", s.disputed && "disputed"].filter(
    (f): f is string => !!f,
  );
  return (
    <li className="flex items-start justify-between gap-2 border-t border-paycard-ink/[0.08] py-1.5 first:border-t-0 @2xl:border-t-0">
      <span className="flex min-w-0 gap-2">
        <span
          aria-hidden="true"
          className={`mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT[s.status]}`}
        />
        <span className="min-w-0">
          <span className="block min-w-0 truncate text-xs font-medium">{s.student}</span>
          {/* Wraps: a flag cut off to "no-…" is the one word that mattered. */}
          <span className="block text-paycard-label text-paycard-ink/55">
            {s.program} · <span className="whitespace-nowrap">{formatMinutes(s.minutes)}</span>
            {flags.map((f) => (
              <span key={f} className="whitespace-nowrap">
                {" "}
                · {f}
              </span>
            ))}
          </span>
        </span>
      </span>
      <span className="shrink-0 text-right">
        <span className="block text-xs font-semibold tabular-nums">
          {s.status === "typed" || missed ? "—" : formatCents((s.minutes * s.centsPerHour) / 60)}
        </span>
        <span className={`block text-paycard-label ${STATUS_TEXT[s.status]}`}>
          {STATUS_LABEL[s.status]}
        </span>
      </span>
    </li>
  );
}

function Footer({
  data,
  refreshing,
  failed,
  next,
  payroll,
}: {
  data: LiveHoursData;
  refreshing: boolean;
  failed: boolean;
  next: LiveHoursData["next"];
  payroll: HoursCardProps["payroll"];
}) {
  const time = new Date(data.generatedAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  const rowClass =
    "group flex items-center justify-between gap-2 rounded-xl bg-paycard-ink/[0.07] px-3 py-2.5 ring-1 ring-inset ring-paycard-ink/[0.06] transition hover:bg-paycard-ink/[0.12]";
  const row = next && next.salary > 0 && (
    <>
      <span>
        <span className="block text-paycard-label text-paycard-ink/55">
          Next pay request{payroll.external ? " · FreshWeek" : ""}
        </span>
        <span className="block text-sm font-semibold tabular-nums">
          {formatDollars(next.salary)}{" "}
          <span className="text-xs font-normal text-paycard-ink/50">so far</span>
        </span>
      </span>
      <ChevronIcon className="h-4 w-4 text-paycard-ink/50 transition group-hover:translate-x-0.5 group-hover:text-paycard-ink" />
    </>
  );
  return (
    <div className="mt-4 @2xl:mt-0">
      {row &&
        (payroll.external ? (
          <a href={payroll.href} target="_blank" rel="noopener noreferrer" className={rowClass}>
            {row}
          </a>
        ) : (
          <Link href={payroll.href} className={rowClass}>
            {row}
          </Link>
        ))}
      {next && next.salary < 0 && (
        <p className="text-xs text-paycard-warn-soft">
          Corrections to sessions already paid come to more than your new hours
          ({formatDollars(next.salary)}). Finance settles that by hand.
        </p>
      )}
      <div className="mt-2.5 flex items-center justify-between gap-2 text-paycard-label text-paycard-ink/45">
        <span className="min-w-0 truncate" aria-live="polite">
          {failed ? `Couldn’t refresh · as of ${time}` : `Updated ${time}`}
        </span>
        <button
          type="button"
          onClick={() => void refresh(true)}
          disabled={refreshing}
          aria-label="Refresh now"
          title="Refresh now"
          className="-mr-1 shrink-0 rounded-md p-1 transition hover:bg-paycard-ink/10 hover:text-paycard-ink disabled:opacity-60"
        >
          <RefreshIcon className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
        </button>
      </div>
    </div>
  );
}

// ----- Icons (inline, so the card carries everything it draws) -----

function svgProps(className?: string) {
  return {
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className,
    "aria-hidden": true,
  };
}

function EyeIcon({ className }: { className?: string }) {
  return (
    <svg {...svgProps(className)}>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.8" />
    </svg>
  );
}

function EyeOffIcon({ className }: { className?: string }) {
  return (
    <svg {...svgProps(className)}>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.8" />
      <path d="M4 4l16 16" />
    </svg>
  );
}

function ChevronIcon({ className }: { className?: string }) {
  return (
    <svg {...svgProps(className)} viewBox="0 0 16 16" strokeWidth={2}>
      <path d="M6 4l4 4-4 4" />
    </svg>
  );
}

function RefreshIcon({ className }: { className?: string }) {
  return (
    <svg {...svgProps(className)}>
      <path d="M20 11.5A8 8 0 0 0 6.3 6.3L4 8.5" />
      <path d="M4 4v4.5h4.5" />
      <path d="M4 12.5a8 8 0 0 0 13.7 5.2l2.3-2.2" />
      <path d="M20 20v-4.5h-4.5" />
    </svg>
  );
}
