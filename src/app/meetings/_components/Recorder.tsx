"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { endMeetingNote } from "../actions";

// A recording is cut into pieces of a few minutes, each a complete audio file
// uploaded as soon as it closes: a closed tab or a dead battery loses at most
// the piece in progress, and the server transcribes while the meeting goes on.
// A piece closes at the first pause after PIECE_MIN_MS (so no word is cut in
// half), or at PIECE_MAX_MS whatever is being said.
const PIECE_MIN_MS = 3 * 60_000;
const PIECE_MAX_MS = 4 * 60_000;
const TICK_MS = 200;
// ponytail: fixed silence threshold; make it adaptive if loud rooms never pause.
const QUIET_RMS = 0.015;
const QUIET_TICKS = 3; // 600 ms of quiet
// Below this it isn't a quiet room but a microphone that gives nothing (muted,
// unplugged, or taken by a call in another tab). Said after a minute of it, or
// after ten seconds of plain zeros, which no working microphone sends.
const NO_SOUND_RMS = 0.002;
const NO_SOUND_MS = 60_000;
const DEAD_MS = 10_000;
const NO_SOUND_TICKS = 20; // a throttled tab ticks rarely: don't judge on one sample
// How long after an upload to ask the server whether it found words in it.
const WORDS_CHECK_MS = 45_000;

type Phase = "idle" | "starting" | "recording" | "paused" | "ending";
// `peak` is the loudest the meter read, null when it never ran.
type Piece = { seq: number; blob: Blob; ms: number; peak: number | null };

function pickMime(): string {
  if (typeof MediaRecorder === "undefined") return "";
  return (
    ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4", "audio/webm"].find(
      (t) => MediaRecorder.isTypeSupported(t),
    ) ?? ""
  );
}

const minutes = (ms: number) => {
  const n = Math.max(1, Math.round(ms / 60_000));
  return n === 1 ? "minute" : `${n} minutes`;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function Recorder({
  meetingId,
  nextSeq,
  savedMs,
}: {
  meetingId: string;
  /** The next piece number (pieces from an earlier session come first). */
  nextSeq: number;
  /** Recorded time already stored on the server. */
  savedMs: number;
}) {
  const router = useRouter();
  // Fixed at mount: saving attendees mid-meeting re-renders the page with a
  // savedMs that already includes pieces this session is counting itself.
  const [baseMs] = useState(savedMs);
  const [phase, setPhase] = useState<Phase>("idle");
  const [elapsed, setElapsed] = useState(0); // this session
  const [level, setLevel] = useState(0);
  const [uploadedMs, setUploadedMs] = useState(0); // this session
  const [waiting, setWaiting] = useState(0); // pieces not yet on the server
  const [silentMs, setSilentMs] = useState(0); // no sound from the microphone, 0 while all is well
  const [micName, setMicName] = useState("");
  const [noWordsMs, setNoWordsMs] = useState(0); // latest stretch the server found no words in
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const r = useRef({
    stream: null as MediaStream | null,
    ctx: null as AudioContext | null,
    analyser: null as AnalyserNode | null,
    rec: null as MediaRecorder | null,
    chunks: [] as Blob[],
    mime: "",
    seq: nextSeq,
    pieceMs: 0,
    totalMs: 0,
    lastTick: 0,
    quiet: 0,
    silentMs: 0,
    silentTicks: 0,
    deadMs: 0,
    warned: false, // the no-sound warning has been shown
    peak: null as number | null, // of the current piece
    wordsFrom: nextSeq, // parts from before the microphone was (re)started don't count
    wordsTimer: 0 as unknown as ReturnType<typeof setTimeout>,
    ticker: 0 as unknown as ReturnType<typeof setInterval>,
    queue: [] as Piece[],
    pumping: false,
    stopping: 0, // recorders stopped whose last chunk hasn't arrived yet
    wake: null as WakeLockSentinel | null,
    phase: "idle" as Phase,
  });

  const go = (p: Phase) => {
    r.current.phase = p;
    setPhase(p);
  };

  // --- uploading -----------------------------------------------------------

  async function pump() {
    const s = r.current;
    if (s.pumping) return;
    s.pumping = true;
    let delay = 2000;
    while (s.queue.length > 0) {
      const piece = s.queue[0];
      let status = 0;
      try {
        const res = await fetch(
          `/api/meeting-notes/${meetingId}/pieces?seq=${piece.seq}&ms=${Math.round(piece.ms)}${piece.peak == null ? "" : `&peak=${piece.peak.toFixed(4)}`}`,
          {
            method: "POST",
            body: piece.blob,
            headers: { "Content-Type": piece.blob.type || s.mime || "audio/webm" },
          },
        );
        status = res.status;
      } catch {
        status = 0; // offline: retry
      }
      if (status >= 200 && status < 300) {
        s.queue.shift();
        setWaiting(s.queue.length);
        setUploadedMs((v) => v + piece.ms);
        setNotice(null);
        clearTimeout(s.wordsTimer);
        s.wordsTimer = setTimeout(() => void checkWords(), WORDS_CHECK_MS);
        delay = 2000;
        continue;
      }
      if ([400, 403, 404, 409, 413, 415].includes(status)) {
        // The server will never take this one; keep going with the rest.
        s.queue.shift();
        setWaiting(s.queue.length);
        setError(`A part of the recording couldn't be saved (error ${status}).`);
        continue;
      }
      setNotice(
        status === 401
          ? "You were signed out. Sign in again in another tab; the recording keeps going and uploads when you're back."
          : "Connection trouble. The audio is kept on this device and uploads when the connection is back.",
      );
      await sleep(delay);
      delay = Math.min(delay * 2, 30_000);
    }
    s.pumping = false;
  }

  /** Ask how much of the latest audio came back without words. */
  async function checkWords() {
    try {
      const res = await fetch(`/api/meeting-notes/${meetingId}/pieces?from=${r.current.wordsFrom}`);
      if (res.ok) setNoWordsMs((await res.json()).noWordsMs ?? 0);
    } catch {
      // Offline: the next upload asks again.
    }
  }

  /** Start a recorder for a new piece; its chunks collect in s.chunks. */
  function openPiece() {
    const s = r.current;
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(s.stream!, {
        ...(s.mime ? { mimeType: s.mime } : {}),
        audioBitsPerSecond: 32_000,
      });
    } catch {
      // Settings this browser won't take: let it pick its own format.
      rec = new MediaRecorder(s.stream!);
      s.mime = "";
    }
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    rec.start();
    s.rec = rec;
    s.chunks = chunks;
    s.pieceMs = 0;
    s.peak = null;
    s.quiet = 0;
  }

  /** Stop a piece's recorder and queue its file once the last chunk is in. */
  function finishPiece(
    rec: MediaRecorder,
    chunks: Blob[],
    { seq, ms, peak }: Omit<Piece, "blob">,
  ) {
    const s = r.current;
    s.stopping++;
    rec.onstop = () => {
      s.stopping--;
      if (chunks.length === 0) return;
      s.queue.push({ seq, ms, peak, blob: new Blob(chunks, { type: rec.mimeType || s.mime }) });
      setWaiting(s.queue.length);
      void pump();
    };
    rec.stop();
  }

  /** Close the current piece for good (End, or the microphone went away). */
  function closePiece() {
    const s = r.current;
    const rec = s.rec;
    if (!rec || rec.state === "inactive") return;
    finishPiece(rec, s.chunks, { seq: s.seq++, ms: s.pieceMs, peak: s.peak });
    s.rec = null;
  }

  /** Start the next piece before closing this one, so nothing falls between. */
  function rotate() {
    const s = r.current;
    const old = s.rec;
    if (!old || old.state === "inactive") return;
    const oldChunks = s.chunks;
    const closed = { seq: s.seq++, ms: s.pieceMs, peak: s.peak };
    openPiece();
    finishPiece(old, oldChunks, closed);
  }

  // --- the clock -----------------------------------------------------------

  function tick() {
    const s = r.current;
    const now = performance.now();
    const delta = now - s.lastTick;
    s.lastTick = now;
    if (s.phase !== "recording") return;
    s.pieceMs += delta;
    s.totalMs += delta;
    setElapsed(s.totalMs);

    let rms = 0;
    if (s.analyser) {
      const buf = new Float32Array(s.analyser.fftSize);
      s.analyser.getFloatTimeDomainData(buf);
      for (const v of buf) rms += v * v;
      rms = Math.sqrt(rms / buf.length);
    }
    setLevel(Math.min(1, rms * 8));
    s.quiet = rms < QUIET_RMS ? s.quiet + 1 : 0;

    // A sleeping meter reads zero too, so it only counts while it runs.
    const metering = s.ctx?.state === "running" && s.analyser != null;
    const muted = s.stream?.getAudioTracks()[0]?.muted ?? false;
    const silent = muted || (metering && rms < NO_SOUND_RMS);
    if (metering) s.peak = Math.max(s.peak ?? 0, rms);
    s.silentMs = silent ? s.silentMs + delta : 0;
    s.silentTicks = silent ? s.silentTicks + 1 : 0;
    s.deadMs = muted || (metering && rms === 0) ? s.deadMs + delta : 0;
    const said = s.silentMs >= NO_SOUND_MS || s.deadMs >= DEAD_MS;
    if (said && s.silentTicks >= NO_SOUND_TICKS) {
      s.warned = true;
      setSilentMs(s.silentMs);
    } else {
      setSilentMs(0);
      if (s.warned && !silent) {
        // Sound is back: what was silent before is no longer worth a warning.
        s.warned = false;
        s.wordsFrom = s.seq + 1;
        setNoWordsMs(0);
      }
    }

    if (
      s.pieceMs >= PIECE_MAX_MS ||
      (s.pieceMs >= PIECE_MIN_MS && s.quiet >= QUIET_TICKS)
    ) {
      rotate();
    }
  }

  // --- controls ------------------------------------------------------------

  async function keepAwake() {
    try {
      r.current.wake = (await navigator.wakeLock?.request("screen")) ?? null;
    } catch {
      // Not supported or refused: recording still works, the screen may sleep.
    }
  }

  async function start() {
    const s = r.current;
    setError(null);
    setNotice(null);
    setNoWordsMs(0);
    s.wordsFrom = s.seq;
    s.mime = pickMime();
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError("This browser can't record audio. Try Chrome or Safari.");
      return;
    }
    go("starting");
    try {
      s.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      go("idle");
      setError("The microphone is blocked. Allow it for this site in the browser's settings, then try again.");
      return;
    }
    setMicName(s.stream.getAudioTracks()[0]?.label ?? "");
    s.stream.getAudioTracks()[0]?.addEventListener("ended", () => {
      if (s.phase === "recording" || s.phase === "paused") {
        closePiece();
        teardown();
        go("idle");
        setError("The microphone stopped. Everything up to now is saved: press Continue recording to go on.");
      }
    });
    try {
      s.ctx = new AudioContext();
      s.analyser = s.ctx.createAnalyser();
      s.analyser.fftSize = 2048;
      s.ctx.createMediaStreamSource(s.stream).connect(s.analyser);
    } catch {
      s.analyser = null; // no meter, pieces then close at PIECE_MAX_MS
    }
    try {
      openPiece();
    } catch {
      teardown();
      go("idle");
      setError("This browser couldn't start recording. Try Chrome or Safari.");
      return;
    }
    s.lastTick = performance.now();
    s.ticker = setInterval(tick, TICK_MS);
    void keepAwake();
    go("recording");
  }

  function pause() {
    r.current.rec?.pause();
    setLevel(0);
    go("paused");
  }

  function resume() {
    r.current.rec?.resume();
    r.current.lastTick = performance.now();
    go("recording");
  }

  /** Let go of the microphone and ask for it again, in the same meeting. */
  function restartMic() {
    closePiece();
    teardown();
    void start();
  }

  function teardown() {
    const s = r.current;
    s.silentMs = 0;
    s.silentTicks = 0;
    s.deadMs = 0;
    s.warned = false;
    setSilentMs(0);
    clearInterval(s.ticker);
    s.stream?.getTracks().forEach((t) => t.stop());
    s.stream = null;
    void s.ctx?.close().catch(() => {});
    s.ctx = null;
    s.analyser = null;
    void s.wake?.release().catch(() => {});
    s.wake = null;
    setLevel(0);
  }

  async function end() {
    const s = r.current;
    if (s.phase === "recording" || s.phase === "paused") {
      closePiece();
      teardown();
    }
    go("ending");
    // Wait for the last piece's file and for every upload to land.
    while (s.stopping > 0 || s.queue.length > 0 || s.pumping) await sleep(300);
    const res = await endMeetingNote(meetingId);
    if (!res.ok) {
      setError(res.error);
      go("idle");
      return;
    }
    router.refresh();
  }

  // Keep the screen on while recording, warn before leaving with audio unsent,
  // and let go of the microphone when the page goes away.
  useEffect(() => {
    const s = r.current;
    const onVisible = () => {
      if (document.visibilityState === "visible" && s.phase === "recording") void keepAwake();
    };
    const onLeave = (e: BeforeUnloadEvent) => {
      if (s.phase === "recording" || s.phase === "paused" || s.queue.length > 0) {
        e.preventDefault();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("beforeunload", onLeave);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("beforeunload", onLeave);
      clearInterval(s.ticker);
      clearTimeout(s.wordsTimer);
      s.stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const warning =
    phase !== "recording"
      ? null
      : silentMs > 0
        ? silentMs < NO_SOUND_MS
          ? "No sound from the microphone."
          : `No sound for the last ${minutes(silentMs)}.`
        : noWordsMs > 0
          ? `No words heard in the last ${minutes(noWordsMs)} of the recording.`
          : null;
  const warned = warning != null;
  const noSound = silentMs > 0;
  const mic = micName && ` (${micName})`;

  // The recorder usually sits in a background tab: say it in the tab's name too.
  useEffect(() => {
    if (!warned) return;
    const was = document.title;
    document.title = noSound ? "No sound! Check the microphone" : "No words heard! Check the microphone";
    return () => {
      document.title = was;
    };
  }, [warned, noSound]);

  // --- view ----------------------------------------------------------------

  const total = baseMs + elapsed;
  const live = phase === "recording" || phase === "paused";
  const unsentMs = Math.max(0, elapsed - uploadedMs);

  return (
    <div className="panel text-center">
      {live || phase === "ending" ? (
        <>
          <p
            className={`inline-flex items-center gap-2 text-xs font-semibold ${
              phase === "recording" ? "text-red-600" : "text-muted-fg"
            }`}
          >
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                phase === "recording" ? "animate-pulse bg-red-600" : "bg-muted-fg"
              }`}
              aria-hidden="true"
            />
            {phase === "recording" ? "Recording" : phase === "paused" ? "Paused" : "Finishing"}
          </p>
          <p className="mt-2 font-mono text-5xl font-semibold tabular-nums text-ink">
            {clock(total)}
          </p>
          <div className="mx-auto mt-4 h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-line">
            <div
              className="h-full rounded-full bg-brand transition-[width] duration-150"
              style={{ width: `${Math.round(level * 100)}%` }}
            />
          </div>
          <p className="mt-1 text-xs text-muted-fg">
            {phase === "recording" ? "Microphone level" : " "}
          </p>

          {phase === "ending" ? (
            <p className="mt-4 text-sm text-muted-fg">
              {waiting > 0
                ? `Uploading the last ${waiting === 1 ? "part" : `${waiting} parts`}...`
                : "Handing the recording over for notes..."}
            </p>
          ) : (
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              {phase === "recording" ? (
                <button
                  type="button"
                  onClick={pause}
                  className="rounded-full border border-line px-4 py-2 text-sm font-semibold text-ink transition hover:bg-canvas"
                >
                  Pause
                </button>
              ) : (
                <button
                  type="button"
                  onClick={resume}
                  className="rounded-full border border-line px-4 py-2 text-sm font-semibold text-ink transition hover:bg-canvas"
                >
                  Resume
                </button>
              )}
              <button
                type="button"
                onClick={end}
                className="rounded-full bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark"
              >
                End meeting and write notes
              </button>
            </div>
          )}

          {warning && (
            <div
              role="alert"
              className="mx-auto mt-4 max-w-md rounded-lg bg-accent-soft px-4 py-3 text-sm text-accent-ink"
            >
              <p className="font-semibold">{warning}</p>
              <p className="mt-1">
                {noSound
                  ? `Check that the microphone${mic} is on and that no call in another tab or app is using it. Earlier parts stay saved.`
                  : `There is sound, but no words could be made out. Move closer to the microphone${mic}, or pick another one in the computer's settings and restart it here.`}
              </p>
              <button
                type="button"
                onClick={restartMic}
                className="mt-2 font-semibold underline underline-offset-2"
              >
                Restart the microphone
              </button>
            </div>
          )}

          <p className="mt-4 text-xs text-muted-fg">
            {waiting > 0
              ? `${waiting === 1 ? "1 part" : `${waiting} parts`} waiting to upload.`
              : unsentMs > 1000
                ? `Saved up to ${clock(baseMs + uploadedMs)}. The rest uploads every few minutes.`
                : warned
                  ? ""
                  : "Everything so far is saved."}{" "}
            Keep this page open.
          </p>
        </>
      ) : (
        <>
          {total > 0 ? (
            <>
              <p className="text-sm text-ink">
                <span className="font-semibold">{clock(total)}</span> recorded so far.
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={start}
                  disabled={phase === "starting"}
                  className="rounded-full border border-line px-4 py-2 text-sm font-semibold text-ink transition hover:bg-canvas disabled:opacity-50"
                >
                  Continue recording
                </button>
                <button
                  type="button"
                  onClick={end}
                  className="rounded-full bg-brand px-4 py-2 text-sm font-semibold text-white transition hover:bg-brand-dark"
                >
                  End meeting and write notes
                </button>
              </div>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={start}
                disabled={phase === "starting"}
                className="inline-flex items-center gap-2.5 rounded-full bg-brand px-6 py-3 text-base font-semibold text-white shadow-sm transition hover:bg-brand-dark disabled:opacity-60"
              >
                <span className="h-3 w-3 rounded-full bg-red-500" aria-hidden="true" />
                {phase === "starting" ? "Starting..." : "Start recording"}
              </button>
              <p className="mx-auto mt-4 max-w-sm text-xs text-muted-fg">
                Put the device in the middle of the table. Speak normally: any mix of
                Uzbek, Russian and English is fine, the notes come out in English.
              </p>
            </>
          )}
        </>
      )}

      {notice && <p className="mt-4 text-xs text-accent-ink">{notice}</p>}
      {error && <p className="mt-4 text-sm text-red-600">{error}</p>}
    </div>
  );
}
