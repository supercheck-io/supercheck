import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";

import { AuthCard, AuthHeader } from "@/components/auth/auth-shell";
import { isMobileAppEnabled } from "@/lib/mobile/enabled";
import { CODE_CHALLENGE, SIGN_IN_STATE } from "@/lib/mobile/sign-in";
import { isCredentialOwnerActive } from "@/lib/security/credential-owner";
import { auth } from "@/utils/auth";
import { MobileAuthorize } from "./mobile-authorize";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sign in to the app | Supercheck",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/** Opened by the mobile app in the phone's browser. Signs in when needed, then asks before it lets the app in. */
export default async function MobileAuthorizePage({
  searchParams,
}: {
  searchParams: Promise<{ code_challenge?: string | string[]; state?: string | string[] }>;
}) {
  if (!isMobileAppEnabled()) notFound();
  const { code_challenge: codeChallenge, state } = await searchParams;
  if (typeof codeChallenge !== "string" || typeof state !== "string" || !CODE_CHALLENGE.test(codeChallenge) || !SIGN_IN_STATE.test(state)) {
    return (
      <AuthCard>
        <AuthHeader status="error" title="Open this page from the app" description="Open the Supercheck app on your phone and choose Sign in." />
      </AuthCard>
    );
  }
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user || !isCredentialOwnerActive(session.user)) {
    redirect(`/sign-in?next=${encodeURIComponent(`/mobile/authorize?code_challenge=${codeChallenge}&state=${state}`)}`);
  }
  return (
    <AuthCard>
      <AuthHeader title="Sign in to the Supercheck app" description="Only continue if you just chose Sign in on your phone." />
      <MobileAuthorize codeChallenge={codeChallenge} state={state} userEmail={session.user.email} />
    </AuthCard>
  );
}
