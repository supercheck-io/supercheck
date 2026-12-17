import {
  resolveCname,
  resolveTxt,
  resolve4,
  resolve6,
} from "node:dns/promises";
import { getStatusPageDomainOwnershipRecord } from "./status-page-domain-guidance";
import { getStatusPageDomainVerificationTargets } from "./status-page-domain";

/**
 * "unproven": the ownership TXT record is not there. "unresolved": it is, but the CNAME or its target
 * did not answer (a proxy that flattens the CNAME). "unavailable": the TXT lookup itself failed.
 */
export type DomainCheckResult = "valid" | "invalid" | "unproven" | "unresolved" | "unavailable";

/** Consecutive daily checks without ownership proof before a verified domain is released. */
export const MISSING_PROOF_CHECKS_BEFORE_RELEASE = 7;

/**
 * Ownership TXT lookup. "absent" is a definitive answer (records without a match, or no such
 * record or name); timeouts and resolver errors are "unknown" and never count against the owner.
 */
export async function lookupStatusPageDomainProofs(
  domain: string,
  pageIds: string[],
): Promise<Record<string, "present" | "absent" | "unknown">> {
  const name = getStatusPageDomainOwnershipRecord(domain, "").name;
  const answer = (value: "present" | "absent" | "unknown") => Object.fromEntries(pageIds.map((id) => [id, value]));
  try {
    // One DNS answer for every page, so the pages are compared against the same records.
    const records = (await resolveTxt(name)).map((record) => record.join(""));
    return Object.fromEntries(
      pageIds.map((id) => [id, records.includes(getStatusPageDomainOwnershipRecord(domain, id).value) ? "present" : "absent"]),
    );
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    return answer(code === "ENODATA" || code === "ENOTFOUND" ? "absent" : "unknown");
  }
}

export async function lookupStatusPageDomainProof(
  domain: string,
  pageId: string,
): Promise<"present" | "absent" | "unknown"> {
  return (await lookupStatusPageDomainProofs(domain, [pageId]))[pageId];
}

/**
 * DNS failures never detach a verified custom domain. A published page keeps
 * its hostname until an operator changes it; a failed lookup only means the
 * hostname is not resolving right now, which is recoverable by fixing DNS.
 *
 * The result is classified for logging and the proof counter: "unproven" means
 * the ownership TXT record is gone (the scheduler releases the domain after
 * several consecutive days), "invalid" is a successful lookup whose CNAME
 * points elsewhere, and "unavailable" means the resolver could not answer
 * (ENOTFOUND, ENODATA, EAI_AGAIN, timeouts) and counts for nothing.
 */
export async function checkStatusPageDomain(
  domain: string,
  pageId: string,
): Promise<DomainCheckResult> {
  const normalize = (value: string) => value.toLowerCase().replace(/\.$/, "");
  const proof = await lookupStatusPageDomainProof(domain, pageId);
  if (proof === "absent") return "unproven";
  if (proof === "unknown") return "unavailable";
  try {
    const targets = getStatusPageDomainVerificationTargets().map(normalize);
    const cnames = await resolveCname(domain);
    const matched = cnames.filter((cname) =>
      targets.includes(normalize(cname)),
    );
    if (!matched.length) return "invalid";
    const addresses = await Promise.allSettled(
      matched.flatMap((target) => [resolve4(target), resolve6(target)]),
    );
    return addresses.some(
      (result) => result.status === "fulfilled" && result.value.length > 0,
    )
      ? "valid"
      : "unresolved";
  } catch {
    // ENOTFOUND, ENODATA, EAI_AGAIN, and timeouts all mean the resolver could
    // not give an answer. Only a successful lookup with mismatched records is
    // definitive evidence that the domain no longer belongs to this page.
    return "unresolved";
  }
}
