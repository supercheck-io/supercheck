import { getPublicStatusPageUrl } from "@/lib/domain-utils";
import { getEffectiveStatusPageDomain } from "@/lib/status-page-domain";

/** The one address search engines should keep: a page opens under its generated address, its chosen one and a custom domain. */
export function statusPageCanonicalUrl(
  page: { subdomain: string; address: string | null; customDomain: string | null; customDomainVerified: boolean | null },
  path = "",
): string {
  return `${getPublicStatusPageUrl({ ...page, appUrl: process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL, statusPageDomain: getEffectiveStatusPageDomain() })}${path}`;
}
