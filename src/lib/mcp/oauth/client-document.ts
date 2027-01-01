/**
 * Reads the document an AI app describes itself with (OAuth Client ID Metadata
 * Documents): its `client_id` IS the address of that document.
 *
 * The address comes from whoever opened the consent page, so this is a request
 * a stranger can aim. `clientFrom` (clients.ts) lets through only addresses on
 * a short list of hosts, and that list is what keeps this off our own network;
 * the limits below are for the day one of those hosts misbehaves. A redirect is
 * refused rather than followed, since it would leave the list.
 *
 * In a file of its own so a test can stand in for the network.
 */
export const TIMEOUT_MS = 5_000;
const MAX_BYTES = 64 * 1024;

export type FetchedDocument = { body: unknown; maxAgeSeconds: number | null };
export type FetchDocument = (url: string) => Promise<FetchedDocument>;

export const fetchClientDocument: FetchDocument = async (url) => {
  // Our own clock, raced against every wait. Handing `fetch` a signal is not
  // enough: once the headers are in, the signal's hold on the body can be
  // garbage collected, and a host that then goes quiet is waited for without end.
  const connection = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const tooSlow = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`took over ${TIMEOUT_MS / 1000} seconds`));
      connection.abort();
    }, TIMEOUT_MS);
  });
  try {
    const response = await Promise.race([
      fetch(url, {
        redirect: "error",
        cache: "no-store",
        signal: connection.signal,
        headers: { Accept: "application/json" },
      }),
      tooSlow,
    ]);
    const refusal = whatIsWrong(response);
    if (refusal) {
      // Nobody will read it, so let the connection go.
      response.body?.cancel().catch(() => {});
      throw new Error(refusal);
    }
    return {
      body: JSON.parse(await textUpTo(response, MAX_BYTES, tooSlow)),
      maxAgeSeconds: maxAge(response.headers.get("cache-control")),
    };
  } finally {
    clearTimeout(timer);
  }
};

function whatIsWrong(response: Response): string | null {
  if (response.status !== 200) return `answered ${response.status}`;
  const type = (response.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const json =
    type === "application/json" ||
    /^application\/[a-z0-9.-]+\+json$/.test(type);
  return json ? null : `answered ${type || "no content type"}, not JSON`;
}

/** The body, given up on as soon as it is too long or `tooSlow`, rather than once it has all arrived. */
async function textUpTo(
  response: Response,
  limit: number,
  tooSlow: Promise<never>,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), tooSlow]);
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error(`is over ${limit} bytes`);
      chunks.push(value);
    }
  } finally {
    // Nothing when it was read to the end; otherwise it lets the connection go.
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** How long the sender says it keeps, in seconds: 0 for "don't", null for not said. */
function maxAge(header: string | null): number | null {
  if (!header) return null;
  if (/\bno-(store|cache)\b/i.test(header)) return 0;
  const found = /\bmax-age=(\d+)/i.exec(header);
  return found ? Number(found[1]) : null;
}
