import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/utils/db';
import { requirements, requirementTags, tags } from '@/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { MAX_TAGS_PER_ENTITY, TagLimitError, tagPatchSchema } from '@/lib/tag-patch';
import { z } from 'zod';
import { checkPermissionWithContext } from '@/lib/rbac/middleware';
import { requireAuthContext, isAuthError, authErrorStatus } from '@/lib/auth-context';
import { getAuditActor } from '@/lib/audit-actor';
import { logAuditEvent } from '@/lib/audit-logger';

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";
// A tag deleted after validation fails the insert with FK violation 23503 (drizzle wraps the driver error in `cause`).
// Only the tag FK: a concurrently deleted test or monitor must not read as a missing tag.
const isFkViolation = (e: unknown) =>
  [e, (e as { cause?: unknown })?.cause].some((x) => {
    const pg = x as { code?: string; constraint_name?: string } | undefined;
    return pg?.code === "23503" && Boolean(pg.constraint_name?.endsWith("_tag_id_tags_id_fk"));
  });

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const context = await requireAuthContext();
    const { project, organizationId } = context;

    // Check permission to view requirements
    const canView = checkPermissionWithContext('requirement', 'view', context);

    if (!canView) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 });
    }

    const { id: requirementId } = await params;

    // Verify requirement exists and belongs to current org/project
    if (!isUuid((await params).id)) return NextResponse.json({ error: "Requirement not found" }, { status: 404 });
    const requirement = await db
      .select({ id: requirements.id })
      .from(requirements)
      .where(and(
        eq(requirements.id, requirementId),
        eq(requirements.organizationId, organizationId),
        eq(requirements.projectId, project.id)
      ))
      .limit(1);

    if (requirement.length === 0) {
      return NextResponse.json({ error: 'Requirement not found' }, { status: 404 });
    }

    // Get tags for the requirement
    const requirementTagsResult = await db
      .select({
        id: tags.id,
        name: tags.name,
        color: tags.color,
        createdByUserId: tags.createdByUserId,
      })
      .from(requirementTags)
      .innerJoin(tags, eq(requirementTags.tagId, tags.id))
      .where(eq(requirementTags.requirementId, requirementId))
      .orderBy(tags.name);

    return NextResponse.json(requirementTagsResult);
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    console.error('Error fetching requirement tags:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    const { project, organizationId } = context;

    // Check permission to update requirements
    const canUpdate = checkPermissionWithContext('requirement', 'update', context);

    if (!canUpdate) {
      return await permissionDeniedResponse(organizationId, 'Insufficient permissions to update requirement tags');
    }

    const { id: requirementId } = await params;
    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const body = read.body;
    const parsed = z.array(z.string().guid()).max(10).safeParse(body?.tagIds);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Tag IDs must be an array of up to 10 valid IDs' }, { status: 400 });
    }
    const validTagIds = parsed.data;

    const normalizedTagIds = Array.from(new Set(validTagIds));

    if (normalizedTagIds.length !== validTagIds.length) {
      return NextResponse.json({ error: 'Duplicate tag IDs are not allowed' }, { status: 400 });
    }

    // Validate maximum number of tags per requirement (10)
    if (normalizedTagIds.length > 10) {
      return NextResponse.json({ error: 'Maximum of 10 tags allowed per requirement' }, { status: 400 });
    }

    // Verify requirement exists AND belongs to current org/project to prevent IDOR
    if (!isUuid((await params).id)) return NextResponse.json({ error: "Requirement not found" }, { status: 404 });
    const requirement = await db
      .select({ id: requirements.id })
      .from(requirements)
      .where(and(
        eq(requirements.id, requirementId),
        eq(requirements.organizationId, organizationId),
        eq(requirements.projectId, project.id)
      ))
      .limit(1);

    if (requirement.length === 0) {
      return NextResponse.json({ error: 'Requirement not found' }, { status: 404 });
    }

    // Verify all tags belong to the same org/project to prevent cross-tenant assignment
    if (normalizedTagIds.length > 0) {
      const validTags = await db
        .select({ id: tags.id })
        .from(tags)
        .where(
          and(
            inArray(tags.id, normalizedTagIds),
            eq(tags.organizationId, organizationId),
            eq(tags.projectId, project.id)
          )
        );

      if (validTags.length !== normalizedTagIds.length) {
        return NextResponse.json(
          { error: 'One or more tags are invalid or not accessible in this project' },
          { status: 400 }
        );
      }
    }

    // Replace atomically so a failed insert cannot leave the requirement with no tags.
    // Looked up before the lock: it may need its own pool connection.
    const actor = await getAuditActor(context.userId);
    await db.transaction(async (tx) => {
      // The same row lock as PATCH, so the two together cannot pass the limit.
      await tx.select({ id: requirements.id }).from(requirements).where(eq(requirements.id, requirementId)).for('update');
      await tx.delete(requirementTags).where(eq(requirementTags.requirementId, requirementId));
      if (normalizedTagIds.length > 0) {
        await tx.insert(requirementTags).values(
          normalizedTagIds.map((tagId) => ({ requirementId, tagId, assignedAt: new Date() }))
        );
      }
      await logAuditEvent(
        {
          userId: context.userId,
          organizationId,
          action: 'requirement_tags_updated',
          resource: 'requirement',
          resourceId: requirementId,
          metadata: { tagIds: normalizedTagIds, projectId: project.id },
          success: true,
        },
        tx,
        { strict: true, actor },
      );
    });

    // Return updated tags
    const updatedTags = await db
      .select({
        id: tags.id,
        name: tags.name,
        color: tags.color,
        createdByUserId: tags.createdByUserId,
      })
      .from(requirementTags)
      .innerJoin(tags, eq(requirementTags.tagId, tags.id))
      .where(eq(requirementTags.requirementId, requirementId))
      .orderBy(tags.name);

    return NextResponse.json(updatedTags);
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    console.error('Error updating requirement tags:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    const { project, organizationId } = context;

    if (!checkPermissionWithContext('requirement', 'update', context)) {
      return await permissionDeniedResponse(organizationId, 'Insufficient permissions to update requirement tags');
    }

    const { id: requirementId } = await params;
    if (!isUuid(requirementId)) return NextResponse.json({ error: "Requirement not found" }, { status: 404 });

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const raw: unknown = read.body;
    const parsed = tagPatchSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid request body: add/remove must be arrays of tag UUIDs' }, { status: 400 });
    }
    const { add, remove } = parsed.data;

    const requirementScope = and(
      eq(requirements.id, requirementId),
      eq(requirements.organizationId, organizationId),
      eq(requirements.projectId, project.id)
    );
    const requirement = await db.select({ id: requirements.id }).from(requirements).where(requirementScope).limit(1);
    if (requirement.length === 0) {
      return NextResponse.json({ error: 'Requirement not found' }, { status: 404 });
    }

    if (add.length > 0) {
      const validTags = await db
        .select({ id: tags.id })
        .from(tags)
        .where(and(inArray(tags.id, add), eq(tags.organizationId, organizationId), eq(tags.projectId, project.id)));
      if (validTags.length !== add.length) {
        return NextResponse.json(
          { error: 'One or more tags are invalid or not accessible in this project' },
          { status: 400 }
        );
      }
    }

    try {
      // Looked up before the lock: it may need its own pool connection.
      const actor = await getAuditActor(context.userId);
      await db.transaction(async (tx) => {
        // Row lock serializes concurrent patches of one requirement so the cap check below cannot be raced.
        const locked = await tx.select({ id: requirements.id }).from(requirements).where(requirementScope).for('update');
        if (locked.length === 0) throw new TagLimitError('not-found');
        if (remove.length > 0) {
          await tx.delete(requirementTags).where(and(eq(requirementTags.requirementId, requirementId), inArray(requirementTags.tagId, remove)));
        }
        if (add.length > 0) {
          await tx.insert(requirementTags).values(add.map((tagId) => ({ requirementId, tagId }))).onConflictDoNothing();
          const [{ count }] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(requirementTags)
            .where(eq(requirementTags.requirementId, requirementId));
          if (count > MAX_TAGS_PER_ENTITY) throw new TagLimitError('limit');
        }
        await logAuditEvent(
          {
            userId: context.userId,
            organizationId,
            action: 'requirement_tags_updated',
            resource: 'requirement',
            resourceId: requirementId,
            metadata: { add, remove, projectId: project.id },
            success: true,
          },
          tx,
          { strict: true, actor },
        );
      });
    } catch (error) {
      if (error instanceof TagLimitError) {
        return error.message === 'not-found'
          ? NextResponse.json({ error: 'Requirement not found' }, { status: 404 })
          : NextResponse.json({ error: `Maximum of ${MAX_TAGS_PER_ENTITY} tags allowed per requirement` }, { status: 400 });
      }
      throw error;
    }

    const updatedTags = await db
      .select({ id: tags.id, name: tags.name, color: tags.color, createdByUserId: tags.createdByUserId })
      .from(requirementTags)
      .innerJoin(tags, eq(requirementTags.tagId, tags.id))
      .where(eq(requirementTags.requirementId, requirementId))
      .orderBy(tags.name);

    return NextResponse.json(updatedTags);
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    if (isFkViolation(error)) return NextResponse.json({ error: "One or more tags no longer exist" }, { status: 400 });
    console.error('Error patching requirement tags:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
