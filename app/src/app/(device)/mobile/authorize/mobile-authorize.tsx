"use client";

import { useState } from "react";

import { AuthCallout } from "@/components/auth/auth-shell";
import { Button } from "@/components/ui/button";
import { signOutAndClear } from "@/lib/auth/sign-out";

const ERROR_COPY: Record<string, string> = {
  impersonation_not_allowed: "You cannot sign in on a phone while impersonating a user. Stop impersonating, then try again.",
  rate_limited: "Too many attempts. Wait a minute and try again.",
  authentication_required: "Your session expired. Reload the page to sign in again.",
};

export function MobileAuthorize({ codeChallenge, state, userEmail }: { codeChallenge: string; state: string; userEmail: string }) {
  const [phase, setPhase] = useState<"idle" | "submitting" | "switching" | "done">("idle");
  const [error, setError] = useState<string | null>(null);
  const [appUrl, setAppUrl] = useState<string | null>(null);

  async function approve() {
    setPhase("submitting");
    setError(null);
    try {
      const response = await fetch("/api/mobile/auth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code_challenge: codeChallenge, state }),
      });
      const body = (await response.json().catch(() => ({}))) as { redirect_to?: string; error?: string };
      if (response.ok && body.redirect_to) {
        // Which server this code is from (RFC 9207): another server may have sent the person here with the app's own request,
        // and the app must not hand the code back to that one.
        const url = new URL(body.redirect_to);
        url.searchParams.set("iss", window.location.origin);
        setAppUrl(url.href);
        setPhase("done");
        window.location.assign(url.href);
        return;
      }
      setError(ERROR_COPY[body.error ?? ""] ?? "Something went wrong. Try again.");
    } catch {
      setError("Could not reach Supercheck. Check your connection and try again.");
    }
    setPhase("idle");
  }

  async function switchAccount() {
    setPhase("switching");
    setError(null);
    try {
      const result = await signOutAndClear();
      if (result?.error) throw new Error("sign out failed");
      window.location.reload();
    } catch {
      setError("Could not sign out. Reload the page and try again.");
      setPhase("idle");
    }
  }

  if (phase === "done" && appUrl) {
    return (
      <div className="flex flex-col gap-4">
        <AuthCallout variant="success" live>You are signed in. Return to the Supercheck app.</AuthCallout>
        {/* Some browsers only open an app from a direct tap. */}
        <Button asChild size="lg" className="w-full"><a href={appUrl}>Open the app</a></Button>
      </div>
    );
  }
  const busy = phase !== "idle";
  return (
    <div className="flex flex-col gap-4">
      <div className="min-w-0 space-y-1">
        <p className="text-xs text-muted-foreground">Account</p>
        <p className="truncate text-sm font-medium" title={userEmail}>{userEmail}</p>
        <button
          type="button"
          onClick={() => void switchAccount()}
          disabled={busy}
          className="inline-flex min-h-11 items-center text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:underline disabled:opacity-50"
        >
          {phase === "switching" ? "Signing out…" : "Use a different account"}
        </button>
      </div>
      {error ? <AuthCallout variant="error">{error}</AuthCallout> : null}
      <Button type="button" size="lg" className="w-full" disabled={busy} onClick={() => void approve()}>
        {phase === "submitting" ? "Signing in…" : "Continue"}
      </Button>
    </div>
  );
}
