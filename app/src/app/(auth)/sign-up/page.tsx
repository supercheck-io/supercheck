"use client";

import { buildOAuthResumePath, sanitizeNextPath, signUpNextPath } from "@/lib/auth/safe-next-path";
import { hardNavigate } from "@/lib/auth/hard-navigate";
import { clearProjectsCache } from "@/hooks/use-project-context";
import { announceProjectChange, reloadProjectContext } from "@/lib/project-navigation";
import { signUp, sendVerificationEmail } from "@/utils/auth-client";
import { useRouter, useSearchParams } from "next/navigation";
import { attributionFromQuery, attributionNextPath, attributionQuery, externalReferrerHost } from "@/lib/attribution";
import { useState, useEffect, useCallback, useMemo, useRef, Suspense } from "react";
import { SignupForm } from "@/components/auth/signup-form";
import { useAppConfig } from "@/hooks/use-app-config";
import { AuthLoading } from "@/components/auth/auth-shell";
import { takeInviteAccepted } from "@/lib/auth/invite-accepted";
import { parseInviteToken, type SignupFormData } from "@/lib/validations/auth";
import type { TurnstileCaptchaRef } from "@/components/auth/turnstile-captcha";

interface InviteData {
  organizationName: string;
  role: string;
  email?: string;
}

/**
 * Sign-Up Page
 * 
 * Cloud mode: INVITATION ONLY — new users without invitation use social auth on sign-in page.
 * Self-hosted mode: Open registration — anyone can create an account with email/password.
 * This allows self-hosted deployments behind corporate proxies to work without OAuth.
 */
// New accounts land on project setup unless an allow-listed continuation says otherwise.
const DEFAULT_SIGN_UP_NEXT = "/setup";

export default function SignUpPage() {
  return (
    <Suspense fallback={<AuthLoading />}>
      <SignUpPageContent />
    </Suspense>
  );
}

function SignUpPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [inviteData, setInviteData] = useState<InviteData | null>(null);
  // Use cached hosting mode from useAppConfig (React Query cached)
  const { isCloudHosted, isSelfHosted, isFetched, error: configError, isSignupEnabled, allowedEmailDomains, emailVerification } = useAppConfig();
  const shouldShowLegalFooter = isFetched && !configError && isCloudHosted;
  // CAPTCHA ref for on-demand token execution (each auth call needs a fresh token)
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
  const nextPath = useMemo(
    () => signUpNextPath(searchParams.get("next")) ?? attributionNextPath(searchParams.toString(), referrerHost),
    [searchParams, referrerHost],
  );
  // The sign-in link keeps the campaign tags of this page, rebuilt from their sanitized values.
  const signInHref = useMemo(() => {
    const tags =
      attributionFromQuery(new URLSearchParams(searchParams.toString())) ??
      attributionFromQuery(new URLSearchParams(nextPath?.split("?")[1] ?? ""));
    return tags?.source ? `/sign-in?${attributionQuery(tags)}` : "/sign-in";
  }, [searchParams, nextPath]);
  // An MCP client's authorization request, carried over from sign-in. It is signed and short-lived, so
  // it is only resumed when the new account is signed in straight away; the email-verification round
  // trip outlives it, and the app then reconnects from the client.
  const oauthResumePath = useMemo(() => buildOAuthResumePath(searchParams), [searchParams]);
  // Where this page sends a visitor who cannot sign up here. Unlike the "Sign in" link, it keeps whatever they came to do.
  const redirectHref = useMemo(() => {
    // The authorization request is signed, so its query travels exactly as it came.
    if (oauthResumePath) return `/sign-in?${oauthResumePath.slice(oauthResumePath.indexOf("?") + 1)}`;
    const params = new URLSearchParams(signInHref.split("?")[1] ?? "");
    // On Cloud, someone who opened /sign-up is starting a trial, so sign-in shows the trial message. Not for invite links.
    if (isCloudHosted && !searchParams.has("invite")) params.set("intent", "start");
    // Campaign tags already travel as utm_*, so a /setup continuation that only carries them is not repeated.
    const next = sanitizeNextPath(searchParams.get("next"));
    if (next && !attributionFromQuery(new URLSearchParams(next.split("?")[1] ?? ""))) params.set("next", next);
    const query = params.toString();
    return query ? `/sign-in?${query}` : "/sign-in";
  }, [oauthResumePath, signInHref, isCloudHosted, searchParams]);

  useEffect(() => {
    // Apply hosting rules once config query resolves.
    // If config fetch fails, useAppConfig falls back to cloud-safe defaults.
    const canApplyHostingRules = isFetched;

    // Cloud mode: invitation-only sign-up. Redirect if no invite token.
    // Self-hosted mode: open registration, no invite token required.
    if (canApplyHostingRules && !inviteToken && isCloudHosted) {
      router.replace(redirectHref);
      return;
    }

    // Self-hosted: when signup is disabled and no invite token, redirect to sign-in
    if (canApplyHostingRules && !inviteToken && isSelfHosted && !isSignupEnabled) {
      router.replace(redirectHref);
      return;
    }

    // Fetch invite data for valid tokens
    if (inviteToken) {
      const fetchInviteData = async () => {
        try {
          const response = await fetch(`/api/invite/${inviteToken}`);
          const data = await response.json();
          if (data.success) {
            setInviteData(data.data);
          } else if (canApplyHostingRules && isCloudHosted) {
            // Invalid invite token in cloud mode, redirect to sign-in. A dead invitation does not travel on.
            router.replace(redirectHref);
          } else if (canApplyHostingRules) {
            // Self-hosted mode: invalid invite should fall back to open sign-up
            router.replace("/sign-up");
          }
        } catch (fetchError) {
          console.error("Error fetching invite data:", fetchError);
          if (canApplyHostingRules && isCloudHosted) {
            // The invitation may still be good, so keep it. A signed authorization request already carries it.
            const [path, query = ""] = redirectHref.split("?");
            const invite = new URLSearchParams(query).has("invite") ? "" : `invite=${encodeURIComponent(inviteToken)}`;
            router.replace(`${path}?${[query, invite].filter(Boolean).join("&")}`);
          } else if (canApplyHostingRules) {
            // Self-hosted mode: invalid invite should fall back to open sign-up
            router.replace("/sign-up");
          }
        }
      };
      fetchInviteData();
    }
  }, [inviteToken, router, isCloudHosted, isSelfHosted, isSignupEnabled, isFetched, configError, redirectHref]);

  /**
   * Helper: get fresh CAPTCHA headers for a single auth API call.
   * Turnstile tokens are single-use, so we must execute a fresh challenge
   * before EACH call to a CAPTCHA-protected endpoint (signUp.email, signIn.email).
   */
  const getFreshCaptchaHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const token = await captchaRef.current?.execute();
    const headers: Record<string, string> = token
      ? { "x-captcha-response": token }
      : {};
    if (inviteToken) {
      headers["x-invite-token"] = inviteToken;
    }
    return headers;
  }, [inviteToken]);

  const handleSubmit = async (values: SignupFormData) => {
    setError(null);
    setIsLoading(true);
    try {
      await createAccount(values);
    } catch (err) {
      console.error("Sign-up error:", err);
      setError("An unexpected error occurred. Please try again.");
      setIsLoading(false);
    }
  };

  const createAccount = async ({ name, email, password }: SignupFormData) => {

    // Validate email matches invitation if present (case/whitespace-insensitive)
    if (inviteData?.email && email.toLowerCase() !== inviteData.email.trim().toLowerCase()) {
      setError("Email must match the invitation email address");
      setIsLoading(false);
      return;
    }

    // Get fresh CAPTCHA token for sign-up
    const signUpHeaders = await getFreshCaptchaHeaders();

    const { error: signUpError } = await signUp.email({
      name,
      email,
      password,
      callbackURL: inviteToken
        ? `/sign-in?verified=true&invite=${encodeURIComponent(inviteToken)}`
        : `/sign-in?verified=true&next=${encodeURIComponent(nextPath ?? DEFAULT_SIGN_UP_NEXT)}`,
      fetchOptions: {
        headers: signUpHeaders,
      },
    });

    if (signUpError) {
      // ── 1. User already exists ───────────────────────────────────────
      // Self-hosted Better Auth returns 422 for duplicate users. Cloud mode
      // (email verification on) returns a generic 200 instead and emails the existing
      // account a sign-in link (see onExistingUserSignUp), so this branch is self-hosted only.
      if (
        signUpError.status === 422 ||
        signUpError.message?.toLowerCase().includes("already exist")
      ) {
        if (inviteToken) {
          // User already has an account — they should sign in instead
          router.push(`/sign-in?invite=${encodeURIComponent(inviteToken)}`);
          return;
        }
        setError("An account with this email already exists. Please sign in instead.");
        setIsLoading(false);
        return;
      }

      // ── 2. CAPTCHA verification failed ───────────────────────────────
      // CAPTCHA plugin returns 403 with message containing "aptcha".
      // This means the request was blocked before user creation.
      // Do NOT confuse with email verification 403.
      if (
        signUpError.message?.toLowerCase().includes("captcha") ||
        signUpError.message?.toLowerCase().includes("missing captcha")
      ) {
        setError("Verification failed. Please try again.");
        setIsLoading(false);
        return;
      }

      // ── 2b. Rejected by our sign-up route before any account was created ──
      // These 403s carry a machine-readable code. They must NOT be treated as
      // the email-verification gate below, or users land on "Check your email"
      // for an account that does not exist.
      const rejectionCode = (signUpError as { code?: string }).code;
      if (rejectionCode === "INVITE_REQUIRED" && inviteToken) {
        setError(
          "We couldn't find a pending invitation for this email. Check the address, or ask your admin to resend the invitation."
        );
        setIsLoading(false);
        return;
      }
      if (
        rejectionCode === "INVITE_REQUIRED" ||
        rejectionCode === "INVITE_EXPIRED" ||
        rejectionCode === "EMAIL_DOMAIN_NOT_ALLOWED" ||
        rejectionCode === "SIGNUP_DISABLED"
      ) {
        setError(signUpError.message || "Sign-up is not available for this email.");
        setIsLoading(false);
        return;
      }

      // Better Auth can create the account before returning the verification gate.
      if (isCloudHosted && inviteToken && signUpError.status === 403) {
        router.push(`/verify-email?email=${encodeURIComponent(email)}&invite=${encodeURIComponent(inviteToken)}&from=signup`);
        return;
      }

      // ── 4. Non-invitation email verification (cloud mode only) ───────
      // Only redirect to verify-email in cloud mode where email verification
      // is required. Self-hosted mode has no email verification requirement.
      if (
        isCloudHosted &&
        (signUpError.message?.includes("verify") ||
        signUpError.status === 403)
      ) {
        router.push(`/verify-email?email=${encodeURIComponent(email)}`);
        return;
      }

      // ── 5. All other errors ──────────────────────────────────────────
      setError(signUpError.message || "An error occurred");
      setIsLoading(false);
      return;
    }

    // ════════════════════════════════════════════════════════════════════
    // Sign-up succeeded (200 OK).
    // Invited accounts verify their email before joining, except on a self-hosted
    // server without SMTP, where no verification email can be sent: the invite link
    // shared by the admin is the proof. Other self-hosted sign-ups keep open registration.
    // ════════════════════════════════════════════════════════════════════

    if ((inviteToken && emailVerification) || isCloudHosted) {
      let notSent = "";
      if (inviteToken && isSelfHosted) {
        const verification = await sendVerificationEmail({
          email,
          callbackURL: `/sign-in?verified=true&invite=${encodeURIComponent(inviteToken)}`,
        }).catch(() => ({ error: true })); // The account exists by now, so go on to the resend page.
        if (verification.error) {
          notSent = "&sent=no"; // The verify page says so and offers to send again.
        }
      }
      const inviteQuery = inviteToken ? `&invite=${encodeURIComponent(inviteToken)}&from=signup` : "";
      router.push(`/verify-email?email=${encodeURIComponent(email)}${inviteQuery}${notSent}`);
      return;
    }

    // Self-hosted mode: session is already established, proceed with setup
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Call setup-defaults endpoint to create default org/project
    try {
      const response = await fetch("/api/auth/setup-defaults", {
        method: "POST",
      });

      if (response.ok) {
        await response.json();
      } else {
        console.warn("⚠️ Could not create defaults, but signup successful");
      }
    } catch (setupError) {
      console.warn(
        "⚠️ Setup defaults failed, but signup successful:",
        setupError
      );
    }

    // If user signed up with an invite token, AUTO-ACCEPT the invitation
    // This eliminates the redundant step of showing the accept page again
    if (inviteToken) {
      takeInviteAccepted(inviteToken);
      try {
        const acceptResponse = await fetch(`/api/invite/${inviteToken}`, {
          method: "POST",
        });
        const acceptResult = await acceptResponse.json();

        if (acceptResponse.ok && acceptResult.success) {
          // Success - continue to the first screen
          console.log(`✅ Auto-accepted invitation to ${acceptResult.data?.organizationName}`);
          announceProjectChange();
          reloadProjectContext(clearProjectsCache, "/setup/welcome");
          return;
        } else {
          console.warn("Could not auto-accept invitation:", acceptResult.error);
        }
      } catch (error) {
        console.error("Error auto-accepting invitation:", error);
      }
      // Fallback to invite page if auto-accept fails
      router.push(`/invite/${inviteToken}`);
      setIsLoading(false);
      return;
    }

    if (oauthResumePath) {
      // The authorize endpoint answers with a redirect, so leave the SPA router.
      hardNavigate(oauthResumePath);
      return;
    }

    // Default: redirect to dashboard (or an allowlisted continuation such as /device)
    // Full load so the layout re-reads the project that setup-defaults just created.
    reloadProjectContext(clearProjectsCache, nextPath ?? DEFAULT_SIGN_UP_NEXT);
  };

  // Handler for CAPTCHA token updates (not needed for on-demand execution,
  // but kept for the initial automatic challenge completion)
  const handleCaptchaToken = useCallback(() => {
    // Token management is now handled via captchaRef.execute()
    // No need to store it — each auth call gets a fresh token
  }, []);

  return (
    <SignupForm
      onSubmit={handleSubmit}
      isLoading={isLoading}
      error={error}
      inviteData={inviteData}
      inviteToken={inviteToken}
      signInHref={signInHref}
      onCaptchaToken={handleCaptchaToken}
      captchaRef={captchaRef}
      isSelfHosted={isSelfHosted}
      shouldShowLegalFooter={shouldShowLegalFooter}
      isSignupEnabled={isSignupEnabled}
      allowedEmailDomains={allowedEmailDomains}
    />
  );
}
