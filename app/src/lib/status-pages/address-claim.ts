import { and, eq, inArray, ne, not, or, sql, type SQL } from "drizzle-orm";
import { statusPageReleasedAddresses as released, statusPages } from "@/db/schema";
import { getEffectiveStatusPageCnameTarget, getEffectiveStatusPageDomain, normalizeStatusPageDomain } from "@/lib/status-page-domain";
import { db } from "@/utils/db";
import { ADDRESS_HOLD_DAYS, ADDRESS_UNUSED_LIMIT, addressAlternatives, addressProblem } from "./address";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class AddressTakenError extends Error {}

const holdStart = sql`now() - make_interval(days => ${ADDRESS_HOLD_DAYS})`;

/** Names this installation itself answers on under the status page domain. */
function ownHostNames(): string[] {
  const suffix = `.${getEffectiveStatusPageDomain()}`;
  return [process.env.APP_URL, process.env.NEXT_PUBLIC_APP_URL, process.env.BETTER_AUTH_URL, getEffectiveStatusPageCnameTarget()]
    .map((host) => normalizeStatusPageDomain(host))
    .filter((host): host is string => !!host?.endsWith(suffix))
    .map((host) => host.slice(0, -suffix.length));
}

export const addressRefusal = (name: string) => addressProblem(name, ownHostNames());

/** The page a visitor means by `name`: its random subdomain, its address, or an address it had until recently. */
export function servedAt(name: string): SQL {
  return or(
    eq(statusPages.subdomain, name),
    eq(statusPages.address, name),
    // Not correlated, so each part of the OR uses its own index.
    sql`${statusPages.id} = (SELECT r.status_page_id FROM status_page_released_addresses r WHERE r.address = ${name} AND r.released_at >= ${holdStart})`,
  )!;
}

/**
 * Call after writing the address, in the same transaction. In that order a name released meanwhile is seen: the write
 * waits for the release to commit, and this next statement then reads its hold.
 */
export async function confirmAddressClaim(tx: Tx, name: string, organizationId: string): Promise<void> {
  const [held] = await tx
    .select({ organizationId: released.organizationId, expired: sql<boolean>`${released.releasedAt} < ${holdStart}` })
    .from(released)
    .where(eq(released.address, name));
  if (held && !held.expired && held.organizationId !== organizationId) throw new AddressTakenError();
  if (held) await tx.delete(released).where(eq(released.address, name));
  const [subdomain] = await tx.select({ id: statusPages.id }).from(statusPages).where(eq(statusPages.subdomain, name)).limit(1);
  if (subdomain) throw new AddressTakenError();
}

/**
 * Whether the organization keeps too many names without showing a page at them, which would block others. Taking back
 * `name` from its own hold adds none. shortcut: claims at the same moment are not counted for each
 * other, so they can pass it; count under a lock if that matters.
 */
export async function keepsTooManyAddresses(organizationId: string, name: string): Promise<boolean> {
  const [row] = await db.execute<{ unused: number }>(sql`
    SELECT (SELECT count(*) FROM status_pages WHERE organization_id = ${organizationId} AND address IS NOT NULL AND status <> 'published')::int
         + (SELECT count(*) FROM status_page_released_addresses WHERE organization_id = ${organizationId} AND address <> ${name} AND released_at >= ${holdStart})::int AS unused`);
  return row.unused >= ADDRESS_UNUSED_LIMIT;
}

/** True when a write failed because another page has the address. */
export function isAddressConflict(error: unknown): boolean {
  const causes = [error, (error as { cause?: unknown } | null)?.cause] as ({ code?: string; constraint_name?: string } | null | undefined)[];
  return causes.some((e) => e?.code === "23505" && e.constraint_name === "status_pages_address_idx");
}

export type AddressCheck = { free: true } | { free: false; message: string | null; suggestion: string | null };

/** Whether this organization could take the name now. `message` is null when it is taken. */
export async function checkAddress(name: string, organizationId: string, own?: { projectId: string; statusPageId: string }): Promise<AddressCheck> {
  const message = addressRefusal(name);
  const alternatives = addressAlternatives(name).filter((candidate) => addressRefusal(candidate) === null);
  const names = [name, ...alternatives];
  const pages = await db
    .select({ address: statusPages.address, subdomain: statusPages.subdomain })
    .from(statusPages)
    .where(and(or(inArray(statusPages.address, names), inArray(statusPages.subdomain, names)), own ? not(and(eq(statusPages.id, own.statusPageId), eq(statusPages.projectId, own.projectId), eq(statusPages.organizationId, organizationId))!) : undefined));
  const holds = await db
    .select({ address: released.address })
    .from(released)
    .where(and(inArray(released.address, names), ne(released.organizationId, organizationId), sql`${released.releasedAt} >= ${holdStart}`));
  const taken = new Set([...pages.flatMap((page) => [page.address, page.subdomain]), ...holds.map((hold) => hold.address)]);
  if (!message && !taken.has(name)) return { free: true };
  return { free: false, message, suggestion: alternatives.find((candidate) => !taken.has(candidate)) ?? null };
}
