import { and, eq, gt, inArray, lte, ne, or, sql } from "drizzle-orm";

import { statusPageAddressHolds, statusPages } from "@/db/schema";
import { getEffectiveStatusPageCnameTarget, getEffectiveStatusPageDomain, isPublicStatusPageHostname, normalizeStatusPageDomain } from "@/lib/status-page-domain";
import { db } from "@/utils/db";
import { ADDRESS_HOLD_DAYS, addressProblem, similarAddresses } from "./address";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class AddressTakenError extends Error {}

const holdEnd = sql`now() - make_interval(days => ${ADDRESS_HOLD_DAYS})`;

/** Why no page of this install can have this address, or null. */
export function addressRefusal(address: string): string | null {
  const domain = getEffectiveStatusPageDomain();
  if (!isPublicStatusPageHostname(domain)) return "Status pages have no address of their own here. Set STATUS_PAGE_DOMAIN to a public domain first";
  const host = `${address}.${domain}`;
  const appHost = normalizeStatusPageDomain(process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || process.env.BETTER_AUTH_URL);
  // The names of this install itself, whatever they are.
  if (host === appHost || host === getEffectiveStatusPageCnameTarget()) return "This address is reserved. Choose another one";
  return addressProblem(address);
}

function violates(error: unknown, constraint: string): boolean {
  const { code, constraint_name, constraint: name, cause } = (error ?? {}) as { code?: string; constraint_name?: string; constraint?: string; cause?: unknown };
  return (code === "23505" && (constraint_name ?? name) === constraint) || (Boolean(cause) && violates(cause, constraint));
}

/**
 * Runs `write`, which gives a page this address, and refuses with AddressTakenError when the name belongs to another page
 * or is still kept for the organization that gave it up. Must run in a transaction, so a refusal undoes the write.
 */
export async function claimAddress<T>(tx: Tx, organizationId: string, address: string, write: () => Promise<T>): Promise<T> {
  await tx
    .delete(statusPageAddressHolds)
    .where(and(eq(statusPageAddressHolds.address, address), or(eq(statusPageAddressHolds.organizationId, organizationId), lte(statusPageAddressHolds.releasedAt, holdEnd))));
  let written: T;
  try {
    written = await write();
  } catch (error) {
    throw violates(error, "status_pages_address_unique") ? new AddressTakenError() : error;
  }
  // After the write: it waits for a page that gives this name up at the same moment, and only then is its hold visible.
  const [held] = await tx.select({ address: statusPageAddressHolds.address }).from(statusPageAddressHolds).where(eq(statusPageAddressHolds.address, address));
  if (held) throw new AddressTakenError();
  return written;
}

/** Which of these names this organization cannot take for the page. */
async function takenAddresses(organizationId: string, addresses: string[], statusPageId?: string): Promise<Set<string>> {
  const [pages, holds] = await Promise.all([
    db
      .select({ address: statusPages.address })
      .from(statusPages)
      .where(and(inArray(statusPages.address, addresses), statusPageId ? ne(statusPages.id, statusPageId) : undefined)),
    db
      .select({ address: statusPageAddressHolds.address })
      .from(statusPageAddressHolds)
      .where(and(inArray(statusPageAddressHolds.address, addresses), ne(statusPageAddressHolds.organizationId, organizationId), gt(statusPageAddressHolds.releasedAt, holdEnd))),
  ]);
  return new Set([...pages, ...holds].map(({ address }) => address!));
}

export interface AddressCheck {
  available: boolean;
  /** Why not, in words for the person. */
  message?: string;
  /** A free name close to it. */
  suggestion?: string;
}

export async function checkAddress(organizationId: string, address: string, statusPageId?: string): Promise<AddressCheck> {
  const refusal = addressRefusal(address);
  const similar = similarAddresses(address).filter((name) => addressRefusal(name) === null);
  const names = refusal ? similar : [address, ...similar];
  const taken = names.length ? await takenAddresses(organizationId, names, statusPageId) : new Set<string>();
  if (!refusal && !taken.has(address)) return { available: true };
  return { available: false, message: refusal ?? "This address is taken", suggestion: similar.find((name) => !taken.has(name)) };
}
