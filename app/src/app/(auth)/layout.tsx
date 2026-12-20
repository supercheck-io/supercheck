import { getCachedAuthSession } from "@/lib/session-cache";
import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { AuthFrame } from "@/components/auth/auth-shell";
import { headers } from "next/headers";
import { PostHogBrowser } from "@/components/analytics/posthog-browser";
import { getAnalyticsBrowserConfig } from "@/lib/analytics/config";

export const metadata: Metadata = {
  title: "Auth | Supercheck",
  description: "Supercheck authentication",
};

export default async function AuthLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getCachedAuthSession();

  if (session) {
    redirect("/");
  }

  const analyticsConfig = getAnalyticsBrowserConfig(await headers());
  return (
    <AuthFrame>
      {analyticsConfig.key ? <PostHogBrowser config={analyticsConfig} /> : null}
      {children}
    </AuthFrame>
  );
}
