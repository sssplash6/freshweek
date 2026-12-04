// Server-only: the two OpenRouter calls meeting notes need, as plain fetches
// (no SDK). Dormant without OPENROUTER_API_KEY: callers check
// `openRouterConfigured()` and say so instead of failing mysteriously.
//
// Models were picked on 2026-12-01 against real Tashkent-dialect Uzbek with
// Russian mixed in, plus an English/Russian clip with the team's names:
// ElevenLabs Scribe v2 was the only one near word-perfect on Uzbek and, given
// the names as key terms, spelled them right (~$0.27 per meeting hour).
// gpt-transcribe came second, so it is the fallback; gpt-4o-mini-transcribe
// skipped Uzbek stretches and Gemini returned three words. Both models can be
// swapped through env without a deploy of code.

import { speakerTurns } from "@/lib/meetingNotes";

const BASE = "https://openrouter.ai/api/v1";

const TRANSCRIBE_MODEL =
  process.env.MEETING_TRANSCRIBE_MODEL ?? "elevenlabs/scribe-v2";
const TRANSCRIBE_FALLBACK = "openai/gpt-transcribe";
const NOTES_MODEL =
  process.env.MEETING_NOTES_MODEL ?? "anthropic/claude-sonnet-5.5";

/** An OpenRouter refusal; `status` tells a bad request (4xx) from an outage. */
export class OpenRouterError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "OpenRouterError";
    this.status = status;
  }
}

// OpenRouter holds back credit for every request in flight, so a burst (a
// backlog of pieces at End, several meetings at once) can be refused with
// 402 while one at a time would go through: seen in the 2026-12-01 stress
// test. Transcriptions queue for a slot instead.
// ponytail: per-process limit; the app runs as one process.
const MAX_TRANSCRIBING = 2;
let transcribing = 0;
const waiting: (() => void)[] = [];

async function inSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (transcribing < MAX_TRANSCRIBING) transcribing++;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await fn();
  } finally {
    // Hand the slot straight to the next in line, or give it back.
    const next = waiting.shift();
    if (next) next();
    else transcribing--;
  }
}

/**
 * The provider refused the input itself (a corrupt or unsupported file), as
 * opposed to an outage or an account problem. Only these codes: a 401 bad
 * key, 402 out of credits or 404 retired model must stay retryable.
 */
export function isRejected(e: unknown): boolean {
  return e instanceof OpenRouterError && [400, 413, 415, 422].includes(e.status);
}

export function openRouterConfigured(): boolean {
  return !!process.env.OPENROUTER_API_KEY;
}

async function post(path: string, body: unknown, timeoutMs: number) {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("OPENROUTER_API_KEY is not set.");
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "X-Title": "FreshWeek meeting notes",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new OpenRouterError(`OpenRouter ${path} ${res.status}: ${text.slice(0, 300)}`, res.status);
  }
  return JSON.parse(text);
}

/**
 * Audio bytes to text. `format` is the container ("webm", "ogg", "m4a"...).
 * `names` bias the spelling of people and terms: ElevenLabs takes them as key
 * terms, OpenAI as a prompt (each rejects or ignores the other's field).
 * ElevenLabs also tells voices apart, so its text comes back as speaker turns.
 */
export async function transcribeAudio(
  audio: Uint8Array,
  format: string,
  names: string[],
): Promise<string> {
  const data = Buffer.from(audio).toString("base64");
  const terms = [...new Set(names.map((n) => n.trim()).filter(Boolean))]
    .map((n) => n.slice(0, 100))
    .slice(0, 200);

  const call = (model: string) =>
    post(
      "/audio/transcriptions",
      {
        model,
        input_audio: { data, format },
        ...(model.startsWith("elevenlabs/")
          ? {
              // Speaker numbers per word (same price, checked 2026-12-04).
              diarize: true,
              response_format: "verbose_json",
              ...(terms.length > 0 ? { keyterms: terms } : {}),
            }
          : {
              prompt: `A Freshman Academy team meeting. Uzbek, Russian and English may be mixed. Names: ${terms.join(", ")}.`,
            }),
      },
      180_000,
    ).then((j) => speakerTurns(j.words) ?? String(j.text ?? "").trim());

  return inSlot(async () => {
    try {
      return await call(TRANSCRIBE_MODEL);
    } catch (e) {
      if (TRANSCRIBE_MODEL === TRANSCRIBE_FALLBACK) throw e;
      console.error("transcribeAudio: primary model failed, trying fallback", e);
      return call(TRANSCRIBE_FALLBACK);
    }
  });
}

/**
 * One chat completion constrained to a JSON schema; returns the parsed
 * object. `require_parameters` keeps OpenRouter from routing to a provider
 * that would ignore the schema.
 */
export async function chatJson(opts: {
  system: string;
  user: string;
  schemaName: string;
  schema: Record<string, unknown>;
}): Promise<unknown> {
  const j = await post(
    "/chat/completions",
    {
      model: NOTES_MODEL,
      messages: [
        { role: "system", content: opts.system },
        { role: "user", content: opts.user },
      ],
      response_format: {
        type: "json_schema",
        json_schema: { name: opts.schemaName, strict: true, schema: opts.schema },
      },
      provider: { require_parameters: true },
      max_tokens: 16000,
    },
    300_000,
  );
  const content = j?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("The notes model returned nothing.");
  }
  // Some providers wrap JSON in a fence even under a schema.
  return JSON.parse(content.replace(/^```(?:json)?\s*|\s*```$/g, ""));
}
