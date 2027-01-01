import type { NextAuthConfig } from "next-auth";
import Google from "next-auth/providers/google";
import { mustSignInAgain, nextOrHome } from "@/lib/safe-next";

// Show Google sign-in only when its credentials are configured, so a demo that
// relies on dev login doesn't surface a broken button.
export const googleEnabled = !!process.env.AUTH_GOOGLE_ID;

// Edge-safe Auth.js config (no database adapter). Shared between the proxy
// (route protection) and the full server config in `src/auth.ts`.
export const authConfig = {
  // trustHost is required when running behind a proxy (Render, etc.) so Auth.js
  // builds correct callback URLs from the forwarded host headers.
  trustHost: true,
  providers: googleEnabled
    ? [
        Google({
          // Any Google account may sign up (no `hd` domain hint any more).
          // Non-company accounts don't get in for free, though: they wait on
          // /pending until a department lead or admin approves them — see
          // lib/approval.ts and the createUser event in src/auth.ts.
          authorization: { params: { prompt: "select_account" } },
        }),
      ]
    : [],
  pages: {
    signIn: "/signin",
    // Send auth errors (e.g. a rejected non-company account) back to the
    // sign-in page so we can show a friendly message instead of the default
    // /api/auth/error screen.
    error: "/signin",
  },
  callbacks: {
    // Anyone with an email may sign in — approval, not the domain, is the
    // gate now (unapproved accounts only ever see /pending). An account with
    // no email at all still can't get in.
    signIn({ user }) {
      return !!user.email;
    },
    // Route protection. Runs in middleware for every matched request.
    authorized({ auth, request: { nextUrl } }) {
      const isLoggedIn = !!auth?.user;
      const isOnDashboard = nextUrl.pathname.startsWith("/dashboard");
      const isOnOnboarding = nextUrl.pathname.startsWith("/onboarding");
      const isOnAdmin = nextUrl.pathname.startsWith("/admin");
      const isOnSignin = nextUrl.pathname.startsWith("/signin");
      // Covers both the page and the PDF handler under /guidelines/file/…,
      // which streams internal documents.
      const isOnGuidelines = nextUrl.pathname.startsWith("/guidelines");

      // Require a session for protected areas. /admin additionally checks the
      // admin allowlist inside the page (needs DB/email, not available here).
      if (isOnDashboard || isOnOnboarding || isOnAdmin || isOnGuidelines) {
        return isLoggedIn; // redirected to signIn page when false
      }
      if (isOnSignin && isLoggedIn && !mustSignInAgain(nextUrl.searchParams)) {
        // Already in, so on to wherever they were going (lib/safe-next.ts).
        const next = nextOrHome(nextUrl.searchParams.get("next"));
        return Response.redirect(new URL(next, nextUrl));
      }
      return true;
    },
    // Persist the user id on the JWT so it's available without a DB read.
    jwt({ token, user }) {
      if (user) {
        token.sub = user.id;
      }
      return token;
    },
    // Expose the user id on the session for server actions / components.
    session({ session, token }) {
      if (token.sub) {
        session.user.id = token.sub;
      }
      return session;
    },
  },
} satisfies NextAuthConfig;
