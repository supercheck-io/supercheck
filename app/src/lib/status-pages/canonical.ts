import type { Metadata } from "next";
import { getPublicStatusPageUrl } from "@/lib/domain-utils";
import { getEffectiveStatusPageDomain } from "@/lib/status-page-domain";
import { canChooseAddress } from "./address";

type Page = { subdomain: string; address: string | null; customDomain: string | null; customDomainVerified: boolean | null };

/** A page opens at several addresses; this names the one search engines should keep. None for an install without a domain. */
export function canonicalStatusPage(page: Page, path = ""): Pick<Metadata, "alternates"> {
  const statusPageDomain = getEffectiveStatusPageDomain();
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL;
  if (!canChooseAddress(statusPageDomain) && !(page.customDomain && page.customDomainVerified)) return {};
  return { alternates: { canonical: `${getPublicStatusPageUrl({ ...page, appUrl, statusPageDomain })}${path}` } };
}
