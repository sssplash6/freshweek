import { redirect } from "next/navigation";

import { signIn } from "@/auth";
import { googleEnabled } from "@/auth.config";
import { mcpEnabled, mcpOrigin, SCOPE } from "@/lib/mcp/config";
import { readForm } from "@/lib/mcp/oauth/form";
import {
  issueAuthCode,
  NOT_ON,
  writeGrantsWith,
} from "@/lib/mcp/oauth/grants";
import { notHere } from "@/lib/mcp/oauth/metadata";
import { consentPage, problemPage } from "@/lib/mcp/oauth/page";
import { gateFor, personAtBrowser } from "@/lib/mcp/oauth/person";
import {
  answerUrl,
  checkAuthorize,
  formToken,
  formTokenHolds,
  refusedOutright,
} from "@/lib/mcp/oauth/request";
import { safeNext, signInAgainFor } from "@/lib/safe-next";

// Reads the session and the database on every request; never prerender.
export const dynamic = "force-dynamic";

/** Never kept: it carries a code, or a refusal meant for one request. */
const seeOther = (location: string) =>
  new Response(null, {
    status: 303,
    headers: { Location: location, "Cache-Control": "no-store" },
  });

/**
 * Where an AI app sends a person to be asked whether it may act for them.
 *
 * Signed out, they sign in as they would to any page and come back to this very
 * address. Signed in, they are always asked: a session is proof of who somebody
 * is, not of what they agreed to, so nothing is ever approved on its own.
 */
export async function GET(request: Request) {
  if (!mcpEnabled()) return notHere();
  const url = new URL(request.url);
  const outright = refusedOutright(url.searchParams);
  if (outright) return problemPage(outright);

  // "Use another account": Google's account chooser, whoever is signed in. The
  // way back leaves the word out, or it would ask for ever. Where Google is not
  // set up there is no chooser, so whoever is signed in stays.
  if (url.searchParams.has("prompt")) {
    const prompt = url.searchParams.get("prompt");
    url.searchParams.delete("prompt");
    if (prompt === "select_account" && googleEnabled) {
      return signIn(
        "google",
        { redirectTo: url.pathname + url.search },
        { prompt: "select_account" },
      );
    }
  }
  const here = url.pathname + url.search;

  const user = await personAtBrowser();
  if (!user) {
    // An address the sign-in page would drop leaves the person on their dashboard
    // wondering what happened, so it is said here instead.
    if (!safeNext(here))
      return problemPage(
        "The app sent a request that is too long to follow. Try connecting again.",
      );
    redirect(signInAgainFor(here));
  }

  // Before the app is looked up: anybody can sign up, and an account nobody has
  // approved must not be able to send this server asking for documents.
  const gate = await gateFor(user, here);
  if (gate) redirect(gate);
  // The same goes for one no admin has turned this on for.
  const switchTo = `${url.pathname}?${new URLSearchParams([...url.searchParams, ["prompt", "select_account"]])}`;
  if (!user.aiAccess) return problemPage(NOT_ON, { status: 403, switchTo });

  const checked = await checkAuthorize(url.searchParams, user.id);
  if (!checked.ok)
    return "page" in checked
      ? problemPage(checked.page)
      : seeOther(checked.redirect);
  return consentPage(checked.request, user, {
    action: here,
    token: formToken(user.id, checked.request),
    switchTo,
    canChangeAlready:
      (await writeGrantsWith(user.id, checked.request.client)).length > 0,
  });
}

/** The person's answer. Everything is checked again: the address is the browser's to send, as it was the first time. */
export async function POST(request: Request) {
  if (!mcpEnabled()) return notHere();
  const url = new URL(request.url);
  const outright = refusedOutright(url.searchParams);
  if (outright) return problemPage(outright);

  const origin = request.headers.get("origin");
  if (origin !== null && origin !== mcpOrigin())
    return problemPage(ASK_AGAIN, { status: 403 });
  const user = await personAtBrowser();
  if (!user) return problemPage(ASK_AGAIN, { status: 403 });
  if (await gateFor(user, "/connect"))
    return problemPage(NOT_YET, { status: 403 });
  if (!user.aiAccess) return problemPage(NOT_ON, { status: 403 });

  const checked = await checkAuthorize(url.searchParams, user.id);
  if (!checked.ok)
    return "page" in checked
      ? problemPage(checked.page)
      : seeOther(checked.redirect);
  const asked = checked.request;

  const form = await readForm(request);
  if (!form || !formTokenHolds(form.token ?? "", user.id, asked))
    return problemPage(ASK_AGAIN, { status: 403 });

  // Only the word "allow" is a yes. A form that says neither is not one we drew.
  if (form.decision !== "allow") {
    return seeOther(
      answerUrl(asked.redirectUri, {
        error: "access_denied",
        state: asked.state,
      }),
    );
  }

  const code = await issueAuthCode({
    userId: user.id,
    clientId: asked.client.id,
    clientHost: asked.client.host,
    clientName: asked.client.name,
    redirectUri: asked.redirectUri,
    challenge: asked.challenge,
    resource: asked.resource,
    // The box can only take away: an app that did not ask to make changes does
    // not get to because somebody added a field.
    scope:
      asked.asksToWrite && form.write === "1"
        ? `${SCOPE.READ} ${SCOPE.WRITE}`
        : SCOPE.READ,
    // The box is only on the page when there is one to end. Left out, nothing is
    // ended: the same app may be on two computers.
    endEarlier: form.end_earlier === "1",
  });
  return seeOther(answerUrl(asked.redirectUri, { code, state: asked.state }));
}

const NOT_YET =
  "Your account can't use FreshWeek yet. Finish signing up there, then connect again.";
const ASK_AGAIN =
  "This page was open too long, or your account changed. Go back to the app and connect again.";
