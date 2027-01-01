import { createHash, createHmac, randomBytes } from "node:crypto";

import { isApprovedUser } from "@/lib/approval";
import { SCOPE } from "@/lib/mcp/config";
import { take } from "@/lib/mcp/limits";
import { loggable } from "@/lib/mcp/log";
import { sameApp } from "@/lib/mcp/oauth/clients";
import { STAFF_BOT_ID, telegramBot } from "@/lib/mcp/oauth/telegram";
import { prisma } from "@/lib/prisma";
import { isProfileComplete } from "@/lib/profile";
import type { McpGrant, Prisma, User } from "@/generated/prisma/client";

/**
 * What a connected AI app holds, from the consent page to the day it ends.
 *
 * The person agrees and the app gets a one-time CODE. It trades the code, with
 * the PKCE verifier only it has, for a GRANT: an access token for an hour, and a
 * refresh token that is swapped for a new pair when the hour is up. The grant is
 * the row the person sees on /connect, and ending it ends every token under it.
 *
 * These open the MCP address they were made for and nothing else. No page or
 * other route of the site looks in McpToken, and `userForAccess` looks nowhere
 * else, so a website session is a stranger here and a token a stranger there.
 *
 * Nothing is stored as issued. Every secret here is 256 random bits, so its
 * plain SHA-256 is enough: there is nothing to guess.
 *
 * Where the time matters the clock is the last argument, so a test can set it.
 */

export const CODE_TTL_SECONDS = 120;
export const ACCESS_TTL_SECONDS = 60 * 60;
export const REFRESH_TTL_DAYS = 30;
/** How long a refresh token that was just swapped still answers. See `refreshTokens`. */
export const GRACE_SECONDS = 60;
/** How long a used code is remembered, so a second use of it can be told apart from a made-up one. */
const USED_CODE_DAYS = 1;

const SECOND = 1000;
const DAY = 24 * 60 * 60 * SECOND;

const hashOf = (secret: string) =>
  createHash("sha256").update(secret).digest("hex");
const newSecret = () => randomBytes(32).toString("base64url");
const after = (now: Date, ms: number) => new Date(now.getTime() + ms);

/**
 * What somebody reads who may use the site, but for whom no admin has turned
 * this on (`aiAccess`). Asked at every door: the consent page, the trade of a
 * code, each refresh, each request to /mcp, and each change when its turn comes.
 */
export const NOT_ON =
  "FreshWeek in Claude and ChatGPT isn't turned on for you yet. Ask an admin.";

/**
 * Whether the SITE is open to this account: approved, and past /onboarding,
 * which is what the dashboard asks before it lets anybody in. The website's own
 * two functions, asked again when the code is traded.
 *
 * `aiAccess` is not asked here, and must not be: whoever fails this is sent to
 * /pending or /onboarding (`gateFor`), and somebody who is past both would be
 * sent straight back, for ever. It is asked beside this, in words (`NOT_ON`).
 *
 * A connection already made does not ask this again. What it asks each time is
 * that the account still exists and has AI access; the approval is `runTool`'s to
 * ask, tool by tool, so that somebody turned away hears why (OPEN_TO_PENDING in
 * run.ts).
 */
export async function mayConnect(
  user: Pick<User, "id" | "email">,
): Promise<boolean> {
  const profile = await prisma.user.findUnique({
    where: { id: user.id },
    select: {
      name: true,
      workPhone: true,
      telegramUsername: true,
      memberships: { select: { id: true } },
    },
  });
  return (
    profile !== null &&
    isProfileComplete(profile) &&
    (await isApprovedUser(user))
  );
}

/* ------------------------------------------------------------------ *
 * The code
 * ------------------------------------------------------------------ */

export type AuthCodeInput = {
  userId: string;
  clientId: string;
  clientHost: string;
  clientName: string | null;
  redirectUri: string;
  challenge: string;
  resource: string;
  scope: string;
  /** End the app's earlier connections that may make changes, once this one exists. */
  endEarlier?: boolean;
};

/** A one-time code for what the person just agreed to. Its plain text is this return value and nowhere else. */
export async function issueAuthCode(
  input: AuthCodeInput,
  now: Date = new Date(),
): Promise<string> {
  // Nothing else would ever remove these: most codes are redeemed within a second.
  await prisma.mcpAuthCode.deleteMany({
    where: { expiresAt: { lte: after(now, -USED_CODE_DAYS * DAY) } },
  });
  const code = newSecret();
  await prisma.mcpAuthCode.create({
    data: {
      ...input,
      codeHash: hashOf(code),
      createdAt: now,
      expiresAt: after(now, CODE_TTL_SECONDS * SECOND),
    },
  });
  return code;
}

export type TokenSet = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
};
type Failed = { error: "invalid_grant" | "invalid_target" };

/**
 * Says in the server's log why an exchange was refused. The app hears only
 * `invalid_grant`, whatever the reason, so its answer says nothing about the
 * code or the token. Never the secret itself.
 */
function refusedBecause(reason: string): void {
  console.warn(`[mcp] token refused: ${reason}`);
}

/**
 * Trades a code for a grant. A code works once.
 *
 * It is marked used before anything is checked, so a wrong verifier or a wrong
 * redirect spends it and it cannot be tried again. A second use ends the grant
 * the first one made (RFC 6749 §4.1.2): two parties held the code, and there is
 * no telling which of them was the app.
 *
 * Every refusal is RETURNED. A throw would roll the transaction back, and with
 * it the mark.
 */
export async function redeemAuthCode(
  input: {
    code: string;
    clientId: string;
    redirectUri: string;
    verifier: string;
    resource: string | null;
  },
  now: Date = new Date(),
): Promise<TokenSet | Failed> {
  const codeHash = hashOf(input.code);
  // Asked before the transaction: it reads the database for itself, and would
  // wait in there for a second connection while holding the first.
  const holder = await prisma.mcpAuthCode.findUnique({
    where: { codeHash },
    select: { user: true },
  });
  // Nobody made it, so there is nobody to ask about.
  if (!holder) {
    refusedBecause("no such code");
    return { error: "invalid_grant" };
  }
  const allowed = await mayConnect(holder.user);
  await sweepTokens(now);
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.mcpAuthCode.updateMany({
      where: { codeHash, usedAt: null },
      data: { usedAt: now },
    });
    const row = await tx.mcpAuthCode.findUnique({
      where: { codeHash },
      include: { user: { select: { aiAccess: true } } },
    });
    if (!row) {
      refusedBecause("no such code");
      return { error: "invalid_grant" };
    }
    if (count === 0) {
      refusedBecause(
        "a code was used twice, so the connection it made is ended",
      );
      if (row.grantId) await endWhere(tx, { id: row.grantId }, now);
      return { error: "invalid_grant" };
    }

    const challenge = createHash("sha256")
      .update(input.verifier)
      .digest("base64url");
    const reason =
      row.expiresAt <= now
        ? "the code is more than two minutes old"
        : row.clientId !== input.clientId
          ? "the code was made for another app"
          : row.redirectUri !== input.redirectUri
            ? "the redirect is not the one the code was made for"
            : row.challenge !== challenge
              ? "the verifier does not match the challenge (PKCE)"
              : !allowed
                ? "the account may no longer use the site"
                : !row.user.aiAccess
                  ? "AI access is not on for this person"
                  : null;
    if (reason) {
      refusedBecause(reason);
      return { error: "invalid_grant" };
    }
    if (input.resource !== null && input.resource !== row.resource) {
      refusedBecause("the code was made for the other address");
      return { error: "invalid_target" };
    }

    // Only now that there is a new one to have instead. One made after the person
    // agreed is none of those they were shown.
    if (row.endEarlier) {
      const client = {
        id: row.clientId,
        host: row.clientHost,
        name: row.clientName,
      };
      const earlier = (
        await writeGrantsWith(row.userId, client, now, tx)
      ).filter((grant) => grant.createdAt <= row.createdAt);
      if (earlier.length > 0)
        await endWhere(tx, { id: { in: earlier.map(({ id }) => id) } }, now);
    }

    const grant = await tx.mcpGrant.create({
      data: {
        userId: row.userId,
        clientId: row.clientId,
        clientHost: row.clientHost,
        clientName: row.clientName,
        resource: row.resource,
        scope: row.scope,
        createdAt: now,
        expiresAt: after(now, REFRESH_TTL_DAYS * DAY),
      },
    });
    await tx.mcpAuthCode.update({
      where: { codeHash },
      data: { grantId: grant.id },
    });
    // Which app came, by which door: what each product really sends is not all
    // written down anywhere, and this is how the first real one is learned.
    console.info(
      `[mcp] connected: client_id=${loggable(row.clientId)} redirect_uri=${row.redirectUri} resource=${row.resource} scope=${row.scope}`,
    );
    return issuePair(tx, grant, newSecret(), now);
  });
}

/** An access token and the refresh token `refreshToken`, for this grant. */
async function issuePair(
  tx: Prisma.TransactionClient,
  grant: McpGrant,
  refreshToken: string,
  now: Date,
): Promise<TokenSet> {
  const refreshUntil = after(now, REFRESH_TTL_DAYS * DAY);
  await tx.mcpToken.create({
    data: {
      grantId: grant.id,
      kind: "REFRESH",
      tokenHash: hashOf(refreshToken),
      createdAt: now,
      expiresAt: refreshUntil,
    },
  });
  await tx.mcpGrant.update({
    where: { id: grant.id },
    data: { expiresAt: refreshUntil },
  });
  return {
    accessToken: await issueAccess(tx, grant, now),
    refreshToken,
    expiresIn: ACCESS_TTL_SECONDS,
    scope: grant.scope,
  };
}

/**
 * Removes every token that has run out, whoever's it was: it is refused from
 * that moment, and nothing else would. Outside the exchange's own transaction,
 * so that two of them sweeping the same rows cannot lock each other out.
 */
async function sweepTokens(now: Date): Promise<void> {
  await prisma.mcpToken.deleteMany({ where: { expiresAt: { lte: now } } });
}

async function issueAccess(
  tx: Prisma.TransactionClient,
  grant: McpGrant,
  now: Date,
): Promise<string> {
  const accessToken = newSecret();
  await tx.mcpToken.create({
    data: {
      grantId: grant.id,
      kind: "ACCESS",
      tokenHash: hashOf(accessToken),
      createdAt: now,
      expiresAt: after(now, ACCESS_TTL_SECONDS * SECOND),
    },
  });
  return accessToken;
}

/* ------------------------------------------------------------------ *
 * Refreshing
 * ------------------------------------------------------------------ */

/**
 * The refresh token that follows `token`.
 *
 * Worked out from it rather than drawn at random, with a key only this server
 * has. That is what lets the grace below hand a second caller the SAME next
 * token without its plain text ever being stored: the caller sends the old one,
 * and the new one is computed again. Without the key an old token says nothing
 * about the next. Changing AUTH_SECRET only ends the grace of tokens
 * swapped in that same minute.
 */
function successorOf(token: string): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is not set.");
  return createHmac("sha256", secret)
    .update(`mcp-refresh:${token}`)
    .digest("base64url");
}

/**
 * Swaps a refresh token for a new pair, and moves the grant's thirty days on.
 *
 * AN OLD TOKEN SENT AGAIN is one of two things. Within a minute it is an app
 * whose own requests raced each other, which both products do: it gets the token
 * its twin got, and a fresh access token. After that minute somebody is holding
 * a copy, so the whole grant ends and the person connects again.
 */
export async function refreshTokens(
  input: { refreshToken: string; clientId: string; resource: string | null },
  now: Date = new Date(),
): Promise<TokenSet | Failed | { error: "slow_down" }> {
  const result = await prisma.$transaction(
    async (tx): Promise<TokenSet | Failed | { error: "slow_down" }> => {
      const find = (token: string) =>
        tx.mcpToken.findUnique({
          where: { tokenHash: hashOf(token) },
          include: {
            grant: { include: { user: { select: { aiAccess: true } } } },
          },
        });

      const row = await find(input.refreshToken);
      const reason =
        !row || row.kind !== "REFRESH"
          ? "no such refresh token"
          : row.expiresAt <= now
            ? "the refresh token has expired"
            : row.grant.revokedAt
              ? "the connection has ended"
              : row.grant.clientId !== input.clientId
                ? "the refresh token belongs to another app"
                : switchedOff(row.grant)
                  ? "the staff bot is switched off"
                  : !row.grant.user.aiAccess
                    ? "AI access is not on for this person"
                    : null;
      if (reason || !row) {
        refusedBecause(reason ?? "no such refresh token");
        return { error: "invalid_grant" };
      }
      const { grant } = row;
      if (input.resource !== null && input.resource !== grant.resource) {
        refusedBecause("the refresh token was made for the other address");
        return { error: "invalid_target" };
      }

      const stolen =
        row.rotatedAt !== null &&
        now.getTime() - row.rotatedAt.getTime() > GRACE_SECONDS * SECOND;
      // An app that only ever renews writes two rows each time. Told to wait and
      // not that its token is no good, which would cost the person the connection.
      // A token that came back too late is no renewal, and is dealt with below.
      if (!stolen && !take("refreshes", grant.id, now.getTime()))
        return { error: "slow_down" };

      // The swap, claimed by whoever writes first.
      const { count } = await tx.mcpToken.updateMany({
        where: { id: row.id, rotatedAt: null },
        data: { rotatedAt: now },
      });
      if (count === 1)
        return issuePair(tx, grant, successorOf(input.refreshToken), now);

      const swappedAt = row.rotatedAt ?? now;
      if (now.getTime() - swappedAt.getTime() > GRACE_SECONDS * SECOND) {
        refusedBecause(
          "a refresh token was used again after it was swapped, so the connection is ended",
        );
        await endWhere(tx, { id: grant.id }, now);
        return { error: "invalid_grant" };
      }

      // Its twin may have swapped again since, so follow on to the one that is
      // live now. Handing back one already swapped would look like theft later.
      let token = successorOf(input.refreshToken);
      let next = await find(token);
      while (next?.rotatedAt) {
        token = successorOf(token);
        next = await find(token);
      }
      if (!next) {
        refusedBecause("the token that followed this one is gone");
        return { error: "invalid_grant" };
      }
      return {
        accessToken: await issueAccess(tx, grant, now),
        refreshToken: token,
        expiresIn: ACCESS_TTL_SECONDS,
        scope: grant.scope,
      };
    },
  );
  await sweepTokens(now);
  return result;
}

/* ------------------------------------------------------------------ *
 * Using a grant
 * ------------------------------------------------------------------ */

export type Access = { user: User; grant: McpGrant; expiresAt: Date };

/**
 * Whether this is a connection of the staff bot's while its setting is blank. The
 * setting is what somebody reaches for when the bot is not to be trusted, so it
 * stops the connections there are and not only new ones. They are not ended:
 * a setting lost by mistake would then cost everybody theirs.
 */
const switchedOff = (grant: Pick<McpGrant, "clientId">): boolean =>
  grant.clientId === STAFF_BOT_ID && telegramBot() === null;

/** Marking the last use is a write, and a busy app calls many times a minute. */
const LAST_USED_EVERY_MS = 60 * SECOND;

/**
 * Whose access token this is, or null when it is unknown, expired, ended, made
 * for the other address, its app is switched off, or the person is.
 *
 * The person is read again on every request, never remembered: somebody deleted
 * at noon is refused at noon, and a lead who lost a department has lost it here.
 */
export async function userForAccess(
  token: string,
  resource: string,
  now: Date = new Date(),
): Promise<Access | null> {
  const row = await prisma.mcpToken.findUnique({
    where: { tokenHash: hashOf(token) },
    include: { grant: { include: { user: true } } },
  });
  if (!row || row.kind !== "ACCESS" || row.expiresAt <= now) return null;
  const { user, ...grant } = row.grant;
  if (
    grant.revokedAt ||
    grant.resource !== resource ||
    switchedOff(grant) ||
    !user.aiAccess
  )
    return null;

  if (
    !grant.lastUsedAt ||
    now.getTime() - grant.lastUsedAt.getTime() > LAST_USED_EVERY_MS
  ) {
    // Not `update`, which throws if the person was deleted a moment ago.
    await prisma.mcpGrant.updateMany({
      where: { id: grant.id },
      data: { lastUsedAt: now },
    });
  }
  return { user, grant, expiresAt: row.expiresAt };
}

/**
 * The person behind a connection that still stands, as they are now, or null.
 *
 * For a change that has been waiting its turn since its token was looked at: in
 * that time the person may have pressed Disconnect, or an admin turned them off,
 * and both say it stops at once.
 */
export async function personStillBehind(grantId: string): Promise<User | null> {
  const found = await prisma.mcpGrant.findUnique({
    where: { id: grantId },
    include: { user: true },
  });
  if (!found) return null;
  const { user, ...grant } = found;
  return grant.revokedAt || switchedOff(grant) || !user.aiAccess ? null : user;
}

export const mayWrite = (scope: string): boolean =>
  scope.split(" ").includes(SCOPE.WRITE);

/** The apps this person has connected and not ended, latest first. */
export function liveGrants(
  userId: string,
  now: Date = new Date(),
  db: Pick<Db, "mcpGrant"> = prisma,
): Promise<McpGrant[]> {
  return db.mcpGrant.findMany({
    where: { userId, revokedAt: null, expiresAt: { gt: now } },
    orderBy: { createdAt: "desc" },
  });
}

/**
 * The live connections this person already has with one app that may make
 * changes. The consent page offers to end them: connecting again without "Make
 * changes for me" adds a connection that may only look, and takes nothing from
 * the ones before it. The host counts too, since the id set up by hand may be
 * more than one app's.
 */
export async function writeGrantsWith(
  userId: string,
  client: { id: string; host: string; name: string | null },
  now: Date = new Date(),
  db: Pick<Db, "mcpGrant"> = prisma,
): Promise<McpGrant[]> {
  return (await liveGrants(userId, now, db)).filter(
    (grant) =>
      sameApp({ id: grant.clientId, name: grant.clientName }, client) &&
      grant.clientHost === client.host &&
      mayWrite(grant.scope),
  );
}

/* ------------------------------------------------------------------ *
 * Ending one
 * ------------------------------------------------------------------ */

type Db = Pick<
  Prisma.TransactionClient,
  "mcpGrant" | "mcpToken" | "mcpAuthCode" | "mcpUpload"
>;

/** The row stays, for the record of what it did; its tokens go, so nothing is left to be used. */
async function endWhere(
  db: Db,
  where: Prisma.McpGrantWhereInput,
  now: Date,
): Promise<number> {
  await db.mcpToken.deleteMany({ where: { grant: where } });
  const { count } = await db.mcpGrant.updateMany({
    where: { AND: [where, { revokedAt: null }] },
    data: { revokedAt: now },
  });
  return count;
}

/** Disconnect: one of this person's own apps. False when it is not theirs, or was ended already. */
export async function endGrant(
  userId: string,
  grantId: string,
  now: Date = new Date(),
): Promise<boolean> {
  return prisma.$transaction(
    async (tx) => (await endWhere(tx, { id: grantId, userId }, now)) > 0,
  );
}

/**
 * Ends everything this person's apps hold, as writes for the caller's own
 * transaction. Inside an interactive one, pass its client as `db` and await them
 * all.
 *
 * Deleting an account needs no call, whether an admin or a lead does it or a
 * sign-up is rejected: every one of these rows cascades from the user
 * (prisma/schema.prisma).
 *
 * The codes go first, and in that order on purpose: a code being traded this
 * moment is held by whoever trades it, so taking it out waits for the connection
 * it makes, which the later writes then see and end. A trade goes the same way,
 * from its code to the tokens it ends, so the two never wait for each other.
 */
export function endGrantsOf(
  userId: string,
  now: Date = new Date(),
  db: Db = prisma,
): Prisma.PrismaPromise<unknown>[] {
  return [
    db.mcpAuthCode.deleteMany({ where: { userId } }),
    db.mcpToken.deleteMany({ where: { grant: { userId } } }),
    db.mcpUpload.deleteMany({ where: { userId } }),
    db.mcpGrant.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: now },
    }),
  ];
}

/**
 * Takes AI access from somebody, as writes for the caller's own transaction: the
 * switch and everything it let in, never one without the other. So turning it on
 * again later brings no old connection back.
 *
 * The admin's switch calls it (src/app/admin/actions.ts). FreshWeek has no other
 * way for somebody to leave but deletion: no archive, no taking an approval back,
 * no changing the address they sign in with. Whoever adds one of those must call
 * this in it, or the switch stays on for the day they return, or for whoever has
 * the account next.
 */
export function endAiAccess(
  userId: string,
  now: Date = new Date(),
): Prisma.PrismaPromise<unknown>[] {
  return [
    prisma.user.updateMany({
      where: { id: userId },
      data: { aiAccess: false },
    }),
    ...endGrantsOf(userId, now),
  ];
}

/**
 * An app handing back a token of its own (RFC 7009). Either kind ends the whole
 * grant: it is what the app does when the person disconnects on its side, and a
 * grant with half its tokens is one nobody asked for.
 */
export async function endByToken(
  token: string,
  clientId: string | null,
  now: Date = new Date(),
): Promise<void> {
  const row = await prisma.mcpToken.findUnique({
    where: { tokenHash: hashOf(token) },
    include: { grant: true },
  });
  if (!row || (clientId !== null && row.grant.clientId !== clientId)) return;
  await prisma.$transaction((tx) => endWhere(tx, { id: row.grantId }, now));
}
