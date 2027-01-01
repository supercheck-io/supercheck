import { PublicStatusPage } from "@/components/status-pages/public-status-page";
import { getPublicStatusPage } from "@/actions/get-public-status-page";
import { getPublicStatusPageBySubdomain } from "@/actions/get-public-status-page-by-subdomain";
import { getPublicComponents } from "@/actions/get-public-components";
import { getPublicIncidents } from "@/actions/get-public-incidents";
import { statusPageCanonicalUrl } from "@/lib/status-pages/canonical-url";
import { toPublicStatusPageProps } from "@/lib/status-pages/public-status-page-props";
import { isStatusPageBrandingHidden } from "@/lib/feature-flags";
import { notFound } from "next/navigation";
import { Metadata } from "next";
import { cache } from "react";

// Public status pages depend on mutable runtime state such as publication,
// components, incidents, and custom-domain verification. Avoid prerender cache.
export const dynamic = "force-dynamic";

type PublicStatusPagePageProps = {
  params: Promise<{
    id: string;
  }>;
};

/**
 * Status page lookup strategy:
 * 1. Try subdomain lookup first (from middleware rewrites)
 * 2. Fallback to ID lookup (for direct access or backward compatibility)
 *
 * This allows both:
 * - https://subdomain.supercheck.io → /status/subdomain
 * - https://app.supercheck.io/status/uuid → Direct ID access
 */
const getStatusPageData = cache(async (idOrSubdomain: string) => {
  // FIX: Only treat as UUID if it matches the full UUID pattern
  // Previous logic incorrectly treated any string with hyphen as UUID
  const looksLikeUUID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      idOrSubdomain
    );

  // Try subdomain lookup first (most common case from middleware)
  if (!looksLikeUUID) {
    const subdomainResult = await getPublicStatusPageBySubdomain(idOrSubdomain);
    if (subdomainResult.success && subdomainResult.statusPage) {
      return subdomainResult.statusPage;
    }
  }
  // Fallback to ID lookup
  const idResult = await getPublicStatusPage(idOrSubdomain);
  if (idResult.success && idResult.statusPage) {
    return idResult.statusPage;
  }
  return null;
});
export async function generateMetadata({
  params,
}: PublicStatusPagePageProps): Promise<Metadata> {
  const resolvedParams = await params;
  const statusPage = await getStatusPageData(resolvedParams.id);

  if (!statusPage) {
    return {
      title: "Status Page Not Found",
    };
  }

  // Build favicon links with cache-busting if custom favicon is configured
  // Use updatedAt timestamp for stable cache-busting that only changes when status page is updated
  const cacheBuster = statusPage.updatedAt
    ? new Date(statusPage.updatedAt).getTime()
    : Date.now();

  const icons = statusPage.faviconLogo
    ? {
      icon: [
        {
          url: `${statusPage.faviconLogo}?v=${cacheBuster}`,
          type: "image/png",
        },
      ],
      shortcut: [
        {
          url: `${statusPage.faviconLogo}?v=${cacheBuster}`,
          type: "image/png",
        },
      ],
      apple: [
        {
          url: `${statusPage.faviconLogo}?v=${cacheBuster}`,
          type: "image/png",
        },
      ],
    }
    : undefined;

  return {
    title: statusPage.headline || statusPage.name,
    description: statusPage.pageDescription || undefined,
    icons,
    alternates: { canonical: statusPageCanonicalUrl(statusPage) },
  };
}

export default async function PublicStatusPagePage({
  params,
}: PublicStatusPagePageProps) {
  const resolvedParams = await params;
  const statusPage = await getStatusPageData(resolvedParams.id);

  if (!statusPage) {
    notFound();
  }

  // Fetch components and incidents for the status page
  const componentsResult = await getPublicComponents(statusPage.id);
  const incidentsResult = await getPublicIncidents(statusPage.id);

  // An empty list on a failed fetch would render a false "All Systems Operational".
  if (!componentsResult.success || !incidentsResult.success) {
    throw new Error("Status page data is temporarily unavailable");
  }

  // Only the fields the client renders go to the browser; the rest of the row stays on the server.
  const publicProps = toPublicStatusPageProps({
    statusPage,
    components: componentsResult.components,
    incidents: incidentsResult.incidents,
  });

  return (
    <PublicStatusPage
      statusPage={publicProps.statusPage}
      components={publicProps.components}
      incidents={publicProps.incidents}
      readAt={new Date().toISOString()}
        idOrSubdomain={resolvedParams.id}
      hideBranding={isStatusPageBrandingHidden()}
      isPublicView
    />
  );
}
