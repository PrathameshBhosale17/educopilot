import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";

import { authorizeCredentials } from "@/lib/credentialsAuthorize";
import { createJwtCallback, createSignOutEvent } from "@/lib/authCallbacks";
import { mongoSessionRevocationStore } from "@/lib/sessionRevocation";

// Task 7: logout must end the session even if a stale copy of the cookie is re-set by a response that
// was already in flight (see lib/authCallbacks.ts for the verified defect and the mechanism).
const jwtCallback = createJwtCallback(mongoSessionRevocationStore);
const signOutEvent = createSignOutEvent(mongoSessionRevocationStore);

/**
 * Auth.js (v5) configuration.
 *
 * Uses the existing `users` collection and `UserModel` from Phase 3 — this
 * is not a second authentication/database system, just the auth layer on
 * top of what already exists (per the Phase 4 instructions).
 *
 * Session strategy is JWT (docs/decisions.md §7): stateless, no separate
 * session collection needed, works cleanly with Next.js server components
 * and middleware.
 */
export const { handlers, auth, signIn, signOut } = NextAuth({
  // Required for Auth.js v5 to accept requests to a host it can't verify
  // automatically (this is exactly what was causing "UntrustedHost: Host
  // must be trusted" on localhost — Auth.js v5 doesn't implicitly trust
  // arbitrary hosts, dev or not, unless told to). Safe for local
  // development and for a single-deployment-target production setup like
  // Vercel; if this app is ever deployed behind multiple/rotating
  // hostnames, revisit this rather than trusting every Host header blindly.
  trustHost: true,
  session: {
    strategy: "jwt",
  },
  pages: {
    signIn: "/login",
  },
  providers: [
    Credentials({
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      // Lookup, bcrypt comparison, rate limits and timing protection live in
      // lib/credentialsAuthorize.ts (unit-testable without NextAuth).
      authorize(credentials, request) {
        return authorizeCredentials(credentials, request);
      },
    }),
  ],
  events: {
    signOut: (message) => signOutEvent(message),
  },
  callbacks: {
    jwt({ token, user }) {
      return jwtCallback({ token, user });
    },
    async session({ session, token }) {
      if (session.user && typeof token.id === "string") {
        session.user.id = token.id;
      }
      return session;
    },
  },
});
