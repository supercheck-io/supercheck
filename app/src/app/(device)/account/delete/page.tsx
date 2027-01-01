import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";

import { AuthCard, AuthHeader } from "@/components/auth/auth-shell";
import { isMobileAppEnabled } from "@/lib/mobile/enabled";
import { auth } from "@/utils/auth";
import { DeleteAccount } from "./delete-account";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Delete account | Supercheck",
  robots: { index: false, follow: false },
};

/** Only where the mobile app is on. Linked from the account dialog and from the mobile app, which opens it in the phone's browser. */
export default async function DeleteAccountPage() {
  if (!isMobileAppEnabled()) notFound();
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user) redirect(`/sign-in?next=${encodeURIComponent("/account/delete")}`);
  return (
    <AuthCard>
      <AuthHeader title="Delete your account" description={session.user.email} />
      <DeleteAccount email={session.user.email} />
    </AuthCard>
  );
}
