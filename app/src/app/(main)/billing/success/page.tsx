"use client";

import { Suspense, useEffect, useState, useCallback, useRef } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { sanitizeNextPath } from "@/lib/auth/safe-next-path";
import { AuthCallout, AuthCard, AuthHeader, AuthLoading } from "@/components/auth/auth-shell";
import { Button } from "@/components/ui/button";
import { ArrowRight, Loader2, RefreshCw } from "lucide-react";

const CHECKOUT_CONTEXT_MISMATCH_MESSAGE = "This checkout belongs to a different organization. Use the project selector to select a project in the checkout organization, then retry confirmation if needed.";

function BillingSuccessContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [countdown, setCountdown] = useState(3);
  const [isVerifying, setIsVerifying] = useState(true);
  const [subscriptionVerified, setSubscriptionVerified] = useState(false);
  const [showRetry, setShowRetry] = useState(false);
  const [paused, setPaused] = useState<{ count: number; names: string[] } | null>(null);
  const pollingRef = useRef<NodeJS.Timeout | null>(null);
  const attemptsRef = useRef(0);
  const pollingGeneration = useRef(0);

  const checkoutId = searchParams.get("checkout_id");
  const organizationId = searchParams.get("organization_id");
  // Set by checkout (e.g. "Monitor this" from the free tools); re-sanitized here.
  const nextPath = sanitizeNextPath(searchParams.get("next"));
  const [navigationError, setNavigationError] = useState<string | null>(null);

  const goToOrganization = useCallback(async () => {
    try {
      // Recheck the current tenant without changing it. An old checkout link
      // must not select another organization or use its paid subscription.
      const response = await fetch("/api/subscription/status", { cache: "no-store" });
      if (!response.ok) throw new Error("Unable to confirm your subscription. Please try again.");
      const current = await response.json();
      if (organizationId && current.organizationId !== organizationId) {
        setSubscriptionVerified(false);
        setShowRetry(true);
        throw new Error(CHECKOUT_CONTEXT_MISMATCH_MESSAGE);
      }
      if (!current.isActive || (current.plan !== "plus" && current.plan !== "pro")) {
        throw new Error("Your subscription is still being confirmed. Please retry verification.");
      }
      router.push(nextPath ?? "/");
      router.refresh();
    } catch (error) {
      setSubscriptionVerified(false);
      setIsVerifying(false);
      setShowRetry(true);
      setNavigationError(error instanceof Error ? error.message : "Unable to open the organization");
    }
  }, [nextPath, organizationId, router]);

  // Verify subscription is active before redirecting
  const verifySubscription = useCallback(async (): Promise<"active" | "pending" | "mismatch"> => {
    try {
      const response = await fetch("/api/subscription/status", {
        cache: "no-store",
      });
      if (response.ok) {
        const data = await response.json();
        if (organizationId && data.organizationId !== organizationId) {
          return "mismatch";
        }
        // Check if subscription is active
        if ((!organizationId || data.organizationId === organizationId) && data.isActive && (data.plan === "plus" || data.plan === "pro")) {
          return "active";
        }
      }
      return "pending";
    } catch {
      return "pending";
    }
  }, [organizationId]);

  const stopPolling = useCallback(() => {
    pollingGeneration.current++;
    if (pollingRef.current) clearTimeout(pollingRef.current);
  }, []);

  const startPolling = useCallback(() => {
    stopPolling();
    const generation = pollingGeneration.current;
    setIsVerifying(true);
    setShowRetry(false);
    setSubscriptionVerified(false);
    setCountdown(3);
    setNavigationError(null);
    attemptsRef.current = 0;

    const pollSubscription = async () => {
      const verified = await verifySubscription();
      if (generation !== pollingGeneration.current) return;
      if (verified === "mismatch") {
        stopPolling();
        setNavigationError(CHECKOUT_CONTEXT_MISMATCH_MESSAGE);
        setSubscriptionVerified(false);
        setIsVerifying(false);
        setShowRetry(true);
        return;
      }
      if (verified === "active") {
        // Paying restores what the plan end paused, not what the owner paused. A failure here hides only this note.
        const billing = await fetch("/api/billing/current", { cache: "no-store", signal: AbortSignal.timeout(5000) }).then((response) => response.ok ? response.json() : null).catch(() => null);
        if (generation !== pollingGeneration.current) return;
        setPaused(billing?.pausedMonitors?.count > 0 && (!organizationId || billing.organizationId === organizationId) ? billing.pausedMonitors : null);
        setSubscriptionVerified(true);
        setIsVerifying(false);
        setShowRetry(false);
        return;
      }

      attemptsRef.current++;
      // Poll for up to 30 seconds (webhooks can be slow sometimes)
      if (attemptsRef.current < 30) {
        // Poll every second
        pollingRef.current = setTimeout(pollSubscription, 1000);
      } else {
        // Bound automatic polling; users can retry delayed webhook confirmation.
        setShowRetry(true);
        setIsVerifying(false);
      }
    };

    pollSubscription();
  }, [organizationId, verifySubscription, stopPolling]);

  // A retry first asks the provider directly, so a lost webhook doesn't wait for the scheduled repair.
  const retryVerification = useCallback(async () => {
    const generation = pollingGeneration.current;
    setIsVerifying(true);
    setShowRetry(false);
    setNavigationError(null);
    const response = await fetch("/api/subscription/reconcile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(organizationId ? { organizationId } : {}),
    }).catch(() => undefined);
    // Left the page while the request was in flight: unmount already stopped polling.
    if (generation !== pollingGeneration.current) return;
    // The customer was deleted at the provider: polling cannot help, so show where to go instead.
    if (response?.status === 409) {
      const body = await response.json().catch(() => null) as { code?: string; error?: string } | null;
      if (generation !== pollingGeneration.current) return;
      if (body?.code === "billing_customer_removed" && body.error) {
        setIsVerifying(false);
        setNavigationError(body.error);
        setShowRetry(true);
        return;
      }
    }
    startPolling();
  }, [organizationId, startPolling]);

  // Start polling on mount - wrapped in setTimeout to avoid synchronous setState warning
  useEffect(() => {
    // Use setTimeout to defer the initial call, avoiding synchronous setState in effect
    const timeoutId = setTimeout(() => {
      startPolling();
    }, 0);

    return () => {
      clearTimeout(timeoutId);
      stopPolling();
    };
  }, [startPolling, stopPolling]);

  useEffect(() => {
    // Only start countdown after subscription is verified, and never take the paused monitors away unread.
    if (!subscriptionVerified || paused) return;

    const timer = setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          // Use setTimeout to avoid calling router.push during render
          setTimeout(() => void goToOrganization(), 0);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [goToOrganization, paused, subscriptionVerified]);

  // Presentation only: every state below comes from the verification logic above.
  const title = isVerifying
    ? "Confirming your subscription"
    : subscriptionVerified ? "Your subscription is active" : "Subscription not confirmed yet";
  const description = isVerifying
    ? "This usually takes a few seconds."
    : subscriptionVerified
      ? navigationError || paused ? "Thanks for subscribing." : `Thanks for subscribing. Taking you to Supercheck in ${countdown}s.`
      : navigationError ? undefined : "Payment can take a moment to reach us. Retry in a few seconds.";

  return (
    <div className="flex min-h-[60vh] items-center justify-center p-4 sm:p-8">
      <AuthCard
        aria-live="polite"
        footer={checkoutId ? <p className="text-center text-xs text-muted-foreground">Checkout reference {checkoutId}</p> : null}
      >
        <AuthHeader title={title} description={description} status={subscriptionVerified ? "success" : undefined} />

        {navigationError && <AuthCallout variant="error">{navigationError}</AuthCallout>}

        {subscriptionVerified && paused && (
          <AuthCallout variant="info">
            {paused.count === 1 ? "1 monitor is still paused" : `${paused.count} monitors are still paused`}: {paused.names.join(", ")}
            {paused.count > paused.names.length ? ` and ${paused.count - paused.names.length} more` : ""}. They stay off until you resume them.{" "}
            <Link href="/monitors" className="font-medium underline underline-offset-4">Open monitors</Link>
          </AuthCallout>
        )}

        <div className="flex flex-col gap-2">
          {showRetry ? (
            <>
              <Button size="lg" className="w-full" onClick={() => void retryVerification()}>
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
                Retry verification
              </Button>
              <Button size="lg" variant="ghost" className="w-full" onClick={() => router.push("/")}>
                Back to projects
              </Button>
            </>
          ) : (
            <Button size="lg" className="w-full" onClick={() => void goToOrganization()} disabled={isVerifying}>
              {isVerifying ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  Confirming…
                </>
              ) : (
                <>
                  Continue to Supercheck
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </>
              )}
            </Button>
          )}
        </div>
      </AuthCard>
    </div>
  );
}

export default function BillingSuccessPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-[60vh] items-center justify-center p-4 sm:p-8">
          <AuthLoading label="Confirming your subscription…" />
        </div>
      }
    >
      <BillingSuccessContent />
    </Suspense>
  );
}
