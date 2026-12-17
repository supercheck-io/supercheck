"use client";

import { buildOAuthResumePath, sanitizeChallengeNext } from "@/lib/auth/safe-next-path";
import { continueAfterSignIn } from "@/lib/auth/after-sign-in";
import { signIn } from "@/utils/auth-client";
import { useRouter, useSearchParams } from "next/navigation";
import { attributionNextPath, externalReferrerHost } from "@/lib/attribution";
import { useState, useEffect, useCallback, useMemo, useRef, Suspense } from "react";
import { LoginForm } from "@/components/auth/login-form";
import type { TurnstileCaptchaRef } from "@/components/auth/turnstile-captcha";
import { AuthLoading } from "@/components/auth/auth-shell";
import { parseInviteToken } from "@/lib/validations/auth";

interface InviteData {
  organizationName: string;
  role: string;
  email?: string;
}

export default function SignInPage() {
  return (
    <Suspense fallback={<AuthLoading />}>
      <SignInPageContent />
    </Suspense>
  );
}

function SignInPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  // The GitHub/Google two-factor gate sends people back here if the code prompt could not start.
  // A refused GitHub/Google sign-up returns here with an error code; the text is always our own.
  const [error, setError] = useState<string | null>(() => {
    const code = searchParams.get("error");
    if (!code) return null;
    // Better Auth's email-verification redirect is /sign-in?verified=true&error=TOKEN_EXPIRED (or INVALID_TOKEN etc.).
    if (searchParams.get("verified") === "true") return "This verification link is invalid or has expired. Please request a new one.";
    if (code === "two_factor") return "We couldn't start two-factor verification. Sign in again.";
    if (code === "SIGNUP_DISABLED") return "New account registration is currently disabled. Please contact your administrator.";
    if (code === "EMAIL_DOMAIN_NOT_ALLOWED") return "Registration is restricted to specific email domains. Please use an allowed email address.";
    if (code === "EMAIL_NOT_VERIFIED") return "Your email address is not verified with that provider. Verify it there and try again.";
    return "We couldn't sign you in with that provider. Please try again.";
  });

  const [isLoading, setIsLoading] = useState(false);
  const [inviteData, setInviteData] = useState<InviteData | null>(null);
  const [isFromNotification, setIsFromNotification] = useState(false);
  const [emailVerified, setEmailVerified] = useState(false);
  const captchaRef = useRef<TurnstileCaptchaRef>(null);

  // Derive invite token from URL params (not state)
  const inviteToken = useMemo(() => parseInviteToken(searchParams.get("invite")), [searchParams]);
  // Campaign tags ride along in the page we continue to after signing in (no cookie or browser storage).
  const [referrerHost, setReferrerHost] = useState<string | null>(null);
  useEffect(() => {
    const host = externalReferrerHost(document.referrer, window.location.hostname);
    // Deferred, like the other effects here, to avoid a synchronous setState in the effect body.
    if (host) setTimeout(() => setReferrerHost(host), 0);
  }, []);
  // Allowlisted continuation (e.g. CLI device approval); never an arbitrary redirect.
  const nextPath = useMemo(
    // An MCP client's authorization request resumes after sign-in; otherwise only
    // the allowlisted `next` continuations apply.
    // `sanitizeChallengeNext` also keeps an OAuth resume carried in `next` by "Sign in again" on the 2FA challenge.
    () =>
      buildOAuthResumePath(searchParams) ??
      sanitizeChallengeNext(searchParams.get("next")),
    [searchParams],
  );
  // Where a brand-new GitHub/Google account continues so the welcome step gets the campaign tags; returning users keep their usual landing page.
  const attributionPath = useMemo(
    () => (nextPath || inviteToken ? null : attributionNextPath(searchParams.toString(), referrerHost)),
    [nextPath, inviteToken, searchParams, referrerHost],
  );

  const getInviteSignInGuidance = useCallback((message?: string) => {
    const normalized = String(message ?? "").toLowerCase();

    if (normalized.includes("too many requests") || normalized.includes("rate limit")) {
      return "Too many sign-in attempts. Please wait a moment and try again, or use the invitation sign-up flow.";
    }

    if (
      normalized.includes("invalid") ||
      normalized.includes("password") ||
      normalized.includes("credential")
    ) {
      return "Could not sign in with these credentials. If you have not created your account yet, click \"Create account\" first.";
    }

    return "It looks like this invited account is not signed up yet. Please click \"Create account\" first.";
  }, []);

  // Fetch invite data - defined before useEffect that uses it
  const fetchInviteData = useCallback(async (token: string) => {
    try {
      const response = await fetch(`/api/invite/${token}`);
      const data = await response.json();
      if (data.success) {
        setInviteData(data.data);
      }
    } catch (fetchError) {
      console.error("Error fetching invite data:", fetchError);
    }
  }, []);

  useEffect(() => {
    const from = searchParams.get("from");
    const verified = searchParams.get("verified");

    // Defer fetchInviteData to avoid synchronous setState in effect body
    if (inviteToken) {
      setTimeout(() => fetchInviteData(inviteToken), 0);
    }

    // Defer state updates to avoid synchronous setState in effect body
    if (from === "notification") {
      setTimeout(() => setIsFromNotification(true), 0);
    }

    // Check if user just verified their email
    if (verified === "true" && !searchParams.get("error")) {
      setTimeout(() => {
        setEmailVerified(true);
        // Clean up the URL without refreshing the page
        const url = new URL(window.location.href);
        url.searchParams.delete("verified");
        window.history.replaceState({}, "", url.toString());
      }, 0);
    }
  }, [searchParams, inviteToken, fetchInviteData]);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    setIsLoading(true);
    const formData = new FormData(event.currentTarget);
    const email = formData.get("email") as string;
    const password = formData.get("password") as string;

    try {
      // Step 1: Check for lockout before attempting sign-in
      const lockoutCheck = await fetch("/api/auth/sign-in/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "pre-check", email }),
      });
      const lockoutData = await lockoutCheck.json();

      if (lockoutData.isLocked) {
        setError(lockoutData.message || "Account temporarily locked. Please try again later.");
        setIsLoading(false);
        return;
      }

      // Step 2: Attempt sign-in via Better Auth
      // Include CAPTCHA token in request headers if available
      // Better Auth captcha plugin validates via x-captcha-response header
      // Turnstile tokens are single-use: request a fresh one for every attempt
      // (a retry after a wrong password would otherwise resend a spent token).
      // No stale-token fallback: a spent token only fails verification server-side.
      const freshToken = await captchaRef.current?.execute();
      const { data, error } = await signIn.email({
        email,
        password,
        fetchOptions: {
          headers: freshToken ? { "x-captcha-response": freshToken } : {},
        },
      });

      if (error) {
        // Classify CAPTCHA first: "Captcha verification failed" also contains
        // "verif" and must not be mistaken for the email-verification gate below.
        // A CAPTCHA rejection says nothing about the credentials: don't count it
        // toward lockout, and don't blame the invitee's account.
        const errorMessage = error.message?.toLowerCase() ?? "";
        if (errorMessage.includes("captcha")) {
          setError("Verification failed. Please try again.");
          return;
        }
        if (inviteToken && errorMessage.includes("verif")) {
          router.push(`/verify-email?email=${encodeURIComponent(email)}&invite=${encodeURIComponent(inviteToken)}`);
          return;
        }
        // Invitees receive guidance while server hooks enforce lockout.
        if (inviteToken) {
          setError(getInviteSignInGuidance(error.message));
          return;
        }

        // Keep pre-lockout errors generic. Exposing attempts remaining only for
        // known accounts enables account enumeration.
        setError(error.message || "An error occurred");
      } else if ((data as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect) {
        // Password accepted; the session starts only after the second factor. Keep the invite and `next` context.
        const query = searchParams.toString();
        router.push(`/sign-in/two-factor${query ? `?${query}` : ""}`);
      } else {
        await continueAfterSignIn({ inviteToken, nextPath, push: router.push });
      }
    } catch (err) {
      console.error("Sign-in error:", err);
      setError("An unexpected error occurred. Please try again.");
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <LoginForm
      nextPath={nextPath}
      attributionPath={attributionPath}
      onSubmit={handleSubmit}
      isLoading={isLoading}
      error={error}
      inviteData={inviteData}
      inviteToken={inviteToken}
      isFromNotification={isFromNotification}
      emailVerified={emailVerified}
      captchaRef={captchaRef}
      startTrial={searchParams.get("intent") === "start"}
    />
  );
}
