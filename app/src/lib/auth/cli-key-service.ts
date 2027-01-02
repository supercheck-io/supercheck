import crypto from "crypto";
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { apikey, jobs, member, projectMembers, user } from "@/db/schema";
import { hasSuperAdminPower } from "@/lib/rbac/super-admin-power";
import { clampExpiry } from "@/lib/auth/cli-token-expiry";
import {
  generateCliToken,
  getApiKeyPrefix,
  hashApiKey,
} from "@/lib/security/api-key-hash";

export const MAX_CLI_TOKENS_PER_PROJECT = 20;

export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface IssueCliKeyInput {
  userId: string;
  organizationId: string;
  projectId: string;
  name: string;
  /** Seconds until expiry; omit/0 for a non-expiring key (dashboard default). */
  expiresInSeconds?: number | null;
  /** Hard upper bound for the key's expiry, e.g. the CLI token that is minting it. */
  notAfter?: Date | null;
  /** Id of the CLI token minting this key: the key is revoked and disabled together with it. */
  parentKeyId?: string | null;
}

export type IssueCliKeyResult =
  | {
      ok: true;
      key: {
        id: string;
        name: string;
        start: string;
        /** Plaintext. Return once; only the hash is persisted. */
        plaintext: string;
        expiresAt: Date | null;
        createdAt: Date;
      };
    }
  | { ok: false; reason: "limit_reached" | "name_conflict" | "parent_expired" | "access_ended" };

/**
 * Serialises CLI-key issuance per project for the rest of the transaction.
 * Dashboard and device-flow issuance both go through here so the count and
 * name checks plus the insert cannot interleave across requests.
 */
export async function lockProjectForKeyIssuance(
  tx: DbTransaction,
  projectId: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`cli-key:${projectId}`}, 0))`,
  );
}

/** CLI keys that are enabled and unexpired: the ones that count toward the per-project cap. */
export async function countUsableCliKeys(tx: DbTransaction, projectId: string): Promise<number> {
  const [{ count }] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(apikey)
    .where(
      and(
        eq(apikey.projectId, projectId),
        isNull(apikey.jobId),
        // Only usable keys count toward the cap: expired or disabled ones must not lock a project out
        // (every browser login mints a new key, so old ones accumulate).
        or(isNull(apikey.enabled), eq(apikey.enabled, true)),
        or(isNull(apikey.expiresAt), gt(apikey.expiresAt, new Date())),
      ),
    );
  return count;
}

/**
 * Issues a project-scoped `sck_live_*` CLI key. Must run inside the caller's
 * transaction so related state (e.g. consuming a device grant) commits or rolls
 * back together with the key.
 */
export async function issueCliApiKey(
  tx: DbTransaction,
  input: IssueCliKeyInput,
): Promise<IssueCliKeyResult> {
  await lockProjectForKeyIssuance(tx, input.projectId);

  const count = await countUsableCliKeys(tx, input.projectId);
  if (count >= MAX_CLI_TOKENS_PER_PROJECT) {
    return { ok: false, reason: "limit_reached" };
  }

  const [existing] = await tx
    .select({ id: apikey.id })
    .from(apikey)
    .where(
      and(
        eq(apikey.projectId, input.projectId),
        isNull(apikey.jobId),
        eq(apikey.name, input.name),
      ),
    )
    .limit(1);
  if (existing) return { ok: false, reason: "name_conflict" };

  if (input.parentKeyId && !(await lockParentKeyShared(tx, input.parentKeyId))) {
    return { ok: false, reason: "parent_expired" };
  }

  const plaintext = generateCliToken(false); // sck_live_*
  const start = getApiKeyPrefix(plaintext);
  const now = new Date();
  const expiresAt = clampExpiry(
    input.expiresInSeconds && input.expiresInSeconds > 0
      ? new Date(now.getTime() + input.expiresInSeconds * 1000)
      : null,
    input.notAfter,
  );
  if (expiresAt && expiresAt <= now) return { ok: false, reason: "parent_expired" };
  const id = crypto.randomUUID();

  await tx.insert(apikey).values({
    id,
    configId: "default",
    name: input.name,
    start,
    prefix: "cli",
    key: hashApiKey(plaintext),
    referenceId: input.userId,
    projectId: input.projectId,
    jobId: null, // CLI tokens are not job-scoped
    enabled: true,
    expiresAt,
    createdAt: now,
    updatedAt: now,
    permissions: ["cli:full"],
    metadata: {
      tokenType: "cli_live",
      organizationId: input.organizationId,
      ...(input.parentKeyId ? { parentKeyId: input.parentKeyId } : {}),
    },
  });

  return {
    ok: true,
    key: { id, name: input.name, start, plaintext, expiresAt, createdAt: now },
  };
}

/**
 * Whether the person still belongs to the project, locked until commit: a removal waits for the key being created and
 * then ends it, or has finished and the key is refused. Take it before any other lock, as the removal does.
 */
export async function lockAccessForKeyIssuance(tx: DbTransaction, userId: string, organizationId: string, projectId: string): Promise<boolean> {
  const [inOrganization] = await tx.select({ id: member.id }).from(member)
    .where(and(eq(member.userId, userId), eq(member.organizationId, organizationId))).for("key share");
  if (inOrganization) return true;
  const [inProject] = await tx.select({ id: projectMembers.id }).from(projectMembers)
    .where(and(eq(projectMembers.userId, userId), eq(projectMembers.projectId, projectId))).for("key share");
  if (inProject) return true;
  const [person] = await tx.select({ role: user.role, twoFactorEnabled: user.twoFactorEnabled }).from(user).where(eq(user.id, userId));
  return Boolean(person) && hasSuperAdminPower(person.role, person.twoFactorEnabled);
}

/** For callers that have no surrounding transaction. */
export function issueCliApiKeyAtomically(
  input: IssueCliKeyInput,
): Promise<IssueCliKeyResult> {
  return db.transaction(async (tx) =>
    (await lockAccessForKeyIssuance(tx, input.userId, input.organizationId, input.projectId))
      ? issueCliApiKey(tx, input)
      : { ok: false, reason: "access_ended" },
  );
}

/** Ids of every key minted, directly or through other minted keys, by `rootId` (not including `rootId`). */
export async function descendantKeyIds(tx: Pick<typeof db, "execute">, rootId: string): Promise<string[]> {
  const rows = await tx.execute<{ id: string }>(sql`
    WITH RECURSIVE tree(id) AS (
      SELECT id::text FROM ${apikey} WHERE metadata->>'parentKeyId' = ${rootId.toLowerCase()}
      UNION
      SELECT k.id::text FROM ${apikey} k JOIN tree ON k.metadata->>'parentKeyId' = tree.id
    ) SELECT id FROM tree`);
  return Array.from(rows, (r) => r.id);
}

/**
 * Called by a mint inside its transaction: share-locks the minting token's row until the mint commits and reports
 * whether it is still enabled. A revoke or disable takes the same row FOR UPDATE (lockKeyTree), so the two serialise:
 * either the child commits first and the revoke sees it, or the revoke commits first and the mint is refused.
 */
export async function lockParentKeyShared(tx: Pick<typeof db, "select">, parentId: string): Promise<boolean> {
  const [parent] = await tx.select({ enabled: apikey.enabled }).from(apikey).where(eq(apikey.id, parentId)).limit(1).for("share");
  return parent?.enabled === true;
}

/**
 * Locks a token and everything minted under it (FOR UPDATE), waiting for mints in flight, and returns the descendant
 * ids as they stand after the locks. Call it inside the transaction that revokes or disables the token.
 */
export async function lockKeyTree(tx: Pick<typeof db, "select" | "execute">, rootId: string): Promise<string[]> {
  await tx.select({ id: apikey.id }).from(apikey).where(eq(apikey.id, rootId)).for("update");
  const locked = new Set<string>();
  for (;;) {
    const all = await descendantKeyIds(tx, rootId);
    const fresh = all.filter((id) => !locked.has(id));
    if (fresh.length === 0) return all;
    // A mint under one of these holds a share lock on it, so this waits for that mint; the next pass then sees its row.
    await tx.select({ id: apikey.id }).from(apikey).where(inArray(apikey.id, fresh)).for("update");
    for (const id of fresh) locked.add(id);
  }
}

/**
 * Self-revoke (logout): deletes only `tokenId` and re-parents its direct children onto its own parent (or makes them
 * roots), so an admin revoke or disable of an ancestor still reaches them. Returns the kept descendant ids.
 */
export async function deleteKeyKeepingChildren(
  tx: DbTransaction,
  tokenId: string,
  scope: { projectId: string; organizationId: string },
): Promise<string[]> {
  const kept = await lockKeyTree(tx, tokenId);
  // Children live in the token's project: CLI keys carry it, trigger keys reach it through their job.
  await tx.execute(sql`
    UPDATE ${apikey} AS k SET updated_at = now(), metadata = CASE
      WHEN p.pid IS NULL THEN k.metadata - 'parentKeyId'
      ELSE jsonb_set(k.metadata, '{parentKeyId}', to_jsonb(p.pid)) END
    FROM (SELECT metadata->>'parentKeyId' AS pid FROM ${apikey} WHERE id = ${tokenId}) p
    WHERE k.metadata->>'parentKeyId' = ${tokenId.toLowerCase()}
      AND (k.project_id = ${scope.projectId}
        OR k.job_id IN (SELECT id FROM ${jobs} WHERE project_id = ${scope.projectId} AND organization_id = ${scope.organizationId}))`);
  // A child outside the project would be orphaned and escape ancestor revokes, so refuse (the transaction rolls back).
  const [orphan] = await tx.select({ id: apikey.id }).from(apikey)
    .where(sql`${apikey.metadata}->>'parentKeyId' = ${tokenId.toLowerCase()}`).limit(1);
  if (orphan) throw new Error(`CLI key ${tokenId} has a child outside its project; refusing to orphan it`);
  await tx.delete(apikey).where(eq(apikey.id, tokenId));
  return kept;
}
