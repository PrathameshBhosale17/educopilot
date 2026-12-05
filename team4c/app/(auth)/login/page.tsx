"use client";

import { use, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { CSRF_ERROR, signInWithCredentials } from "@/lib/credentialsSignIn";
import { afterLoginPath, SESSION_EXPIRED_REASON } from "@/lib/callbackUrl";
import { clearClientQueryCache, clearSignedOutClientState, probeSessionEnded } from "@/lib/sessionExpiry";
import { GraduationCap } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PasswordInput } from "@/components/shared/password-input";

type LoginSearchParams = { [key: string]: string | string[] | undefined };

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default function LoginPage({ searchParams }: { searchParams?: Promise<LoginSearchParams> }) {
  const router = useRouter();
  // Task 17: `?reason=session-expired` (set by the expiry recovery and by proxy.ts when a stale session
  // cookie was present) shows a short notice; `?callbackUrl=` returns the user to the page they were on,
  // accepted only when it is a safe in-app path (lib/callbackUrl.ts), otherwise /dashboard.
  const params = searchParams ? use(searchParams) : {};
  const sessionExpired = firstValue(params.reason) === SESSION_EXPIRED_REASON;
  const callbackUrl = firstValue(params.callbackUrl);

  // Reached after an expiry (including a reload with an expired cookie, where no client code of the old
  // session ran): make sure none of the signed-out user's local state (persisted store, composer drafts,
  // cached queries) survives into the next sign-in. Local only; nothing on the server is touched.
  // `reason` is only a URL parameter (anyone can link to it), so the cleanup runs ONLY when a protected
  // API confirms this browser has no valid session: a still-signed-in user or a network failure keeps
  // every draft and all local state.
  useEffect(() => {
    if (!sessionExpired) return;
    let cancelled = false;
    void probeSessionEnded().then((ended) => {
      if (ended && !cancelled) clearSignedOutClientState();
    });
    return () => {
      cancelled = true;
    };
  }, [sessionExpired]);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setIsSubmitting(true);

    try {
      // Task 8: retries once on the CSRF race (lib/credentialsSignIn.ts).
      const result = await signInWithCredentials(email, password);

      if (result?.error) {
        // `rate_limited` comes from RateLimitedSignin (lib/credentialsAuthorize.ts);
        // it is sent whether or not the account exists. A CSRF failure is not a
        // wrong password, so it gets the neutral message instead.
        setError(
          result.code === "rate_limited"
            ? "Too many sign-in attempts. Please wait a few minutes and try again."
            : result.code === "service_unavailable"
              ? "Sign-in is temporarily unavailable. Please try again in a moment."
              : result.error === CSRF_ERROR
              ? "Something went wrong. Please try again."
              : "Invalid email or password."
        );
        return;
      }

      // Task 17: a fresh session starts with an empty query cache (no previous user's data).
      clearClientQueryCache();
      router.push(afterLoginPath(callbackUrl));
      router.refresh();
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <Card className="w-full max-w-sm shadow-[var(--shadow-lg)]">
      <CardHeader>
        <div className="mb-1 flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 lg:hidden">
          <GraduationCap className="h-5 w-5 text-brand-indigo" aria-hidden="true" />
        </div>
        <CardTitle>Log in</CardTitle>
        <CardDescription>Welcome back to your learning workspace.</CardDescription>
      </CardHeader>
      <form onSubmit={handleSubmit}>
        <CardContent className="flex flex-col gap-4">
          {sessionExpired && !error ? (
            <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
              Your session has expired. Please sign in again.
            </p>
          ) : null}

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="email">Email</Label>
            <Input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="password">Password</Label>
            <PasswordInput
              id="password"
              name="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        </CardContent>
        <CardFooter className="flex flex-col gap-4">
          <Button type="submit" className="w-full" disabled={isSubmitting}>
            {isSubmitting ? "Logging in…" : "Log in"}
          </Button>
          <p className="text-center text-sm text-muted-foreground">
            Don&apos;t have an account?{" "}
            <Link href="/signup" className="text-foreground underline underline-offset-4">
              Sign up
            </Link>
          </p>
        </CardFooter>
      </form>
    </Card>
  );
}
