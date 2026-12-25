import { logAuditEvent } from "@/lib/audit-logger";
import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/utils/db';
import { tags, testTags, requirementTags, monitorTags, monitors } from '@/db/schema';
import { eq, count, and, ne, sql } from 'drizzle-orm';
import { liveMonitor } from '@/lib/deletion/visibility';
import { checkPermissionWithContext } from '@/lib/rbac/middleware';
import { requireAuthContext, isAuthError, authErrorStatus } from '@/lib/auth-context';
import { createLogger } from '@/lib/logger/index';
import { tagNameError, tagColorError, isTagNameConflict } from '@/lib/tag-validation';

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";
const logger = createLogger({ module: 'tags' }) as {
  debug: (data: unknown, msg?: string) => void;
  info: (data: unknown, msg?: string) => void;
  warn: (data: unknown, msg?: string) => void;
  error: (data: unknown, msg?: string) => void;
};

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    const { project, organizationId } = context;

    const resolvedParams = await params;
    const tagId = resolvedParams.id;

    if (!tagId) {
      return NextResponse.json({ error: 'Tag ID is required' }, { status: 400 });
    }

    // Check if the tag exists, scoped to current org/project to prevent IDOR
    if (!isUuid((await params).id)) return NextResponse.json({ error: "Tag not found" }, { status: 404 });
    // Lock the tag row: join-table inserts take FOR KEY SHARE on it through their foreign keys,
    // so an assignment cannot commit between the usage counts and the delete.
    const deleted: { tag?: typeof tags.$inferSelect } = {};
    const response = await db.transaction(async (tx) => {
      const existingTag = await tx
        .select()
        .from(tags)
        .where(and(
          eq(tags.id, tagId),
          eq(tags.organizationId, organizationId),
          eq(tags.projectId, project.id)
        ))
        .limit(1)
        .for('update');

      if (existingTag.length === 0) {
        return NextResponse.json({ error: 'Tag not found' }, { status: 404 });
      }

      // Check permission to delete tag, including creator check for PROJECT_EDITOR
      const canDelete = checkPermissionWithContext('tag', 'delete', context, {
        resourceCreatorId: existingTag[0].createdByUserId ?? undefined,
      });
    
      if (!canDelete) {
        return await permissionDeniedResponse(organizationId, 'Insufficient permissions to delete this tag');
      }

      // Check if the tag is being used in any tests
      const testUsageCount = await tx
        .select({ count: count() })
        .from(testTags)
        .where(eq(testTags.tagId, tagId));

      // Check if the tag is being used in any requirements
      const requirementUsageCount = await tx
        .select({ count: count() })
        .from(requirementTags)
        .where(eq(requirementTags.tagId, tagId));

      // Check if the tag is being used in any monitors
      const monitorUsageCount = await tx
        .select({ count: count() })
        .from(monitorTags)
        .innerJoin(monitors, eq(monitors.id, monitorTags.monitorId))
        .where(and(eq(monitorTags.tagId, tagId), liveMonitor()));

      const testCount = testUsageCount[0]?.count ?? 0;
      const requirementCount = requirementUsageCount[0]?.count ?? 0;
      const monitorCount = monitorUsageCount[0]?.count ?? 0;
      const totalUsageCount = testCount + requirementCount + monitorCount;

      if (totalUsageCount > 0) {
        // Build a descriptive error message
        const usageDetails: string[] = [];
        if (testCount > 0) {
          usageDetails.push(`${testCount} test${testCount === 1 ? '' : 's'}`);
        }
        if (requirementCount > 0) {
          usageDetails.push(`${requirementCount} requirement${requirementCount === 1 ? '' : 's'}`);
        }
        if (monitorCount > 0) {
          usageDetails.push(`${monitorCount} monitor${monitorCount === 1 ? '' : 's'}`);
        }
        const usageText = usageDetails.length > 1
          ? `${usageDetails.slice(0, -1).join(', ')} and ${usageDetails[usageDetails.length - 1]}`
          : usageDetails[0];

        return NextResponse.json({
          error: `Cannot delete tag "${existingTag[0].name}" because it is currently used in ${usageText}. Please remove the tag from all resources before deleting it.`,
          usageCount: totalUsageCount,
          testCount,
          requirementCount,
          monitorCount,
          tagName: existingTag[0].name
        }, { status: 409 });
      }

      // Delete the tag
      await tx
        .delete(tags)
        .where(eq(tags.id, tagId));

      deleted.tag = existingTag[0];
      return NextResponse.json({ 
        message: 'Tag deleted successfully',
        deletedTag: existingTag[0]
      });
    });
    if (deleted.tag) {
      await logAuditEvent({
        userId: context.userId,
        organizationId,
        action: 'tag_deleted',
        resource: 'tag',
        resourceId: tagId,
        metadata: { tagName: deleted.tag.name, projectId: project.id, projectName: project.name },
        success: true,
      });
    }
    return response;
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    logger.error({ err: error }, 'Error deleting tag');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const context = await requireAuthContext();
    const { project, organizationId } = context;

    // Check permission to view tags
    const canView = checkPermissionWithContext('tag', 'view', context);

    if (!canView) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 });
    }

    const resolvedParams = await params;
    const tagId = resolvedParams.id;

    if (!tagId) {
      return NextResponse.json({ error: 'Tag ID is required' }, { status: 400 });
    }

    // Get the tag - SCOPED BY ORG/PROJECT to prevent IDOR
    if (!isUuid((await params).id)) return NextResponse.json({ error: "Tag not found" }, { status: 404 });
    const tag = await db
      .select()
      .from(tags)
      .where(and(
        eq(tags.id, tagId),
        eq(tags.organizationId, organizationId),
        eq(tags.projectId, project.id)
      ))
      .limit(1);

    if (tag.length === 0) {
      return NextResponse.json({ error: 'Tag not found' }, { status: 404 });
    }

    return NextResponse.json(tag[0]);
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    logger.error({ err: error }, 'Error fetching tag');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    const { project, organizationId } = context;

    // Check permission to update tags
    const canUpdate = checkPermissionWithContext('tag', 'update', context);

    if (!canUpdate) {
      return await permissionDeniedResponse(organizationId, 'Insufficient permissions to update tags');
    }

    const resolvedParams = await params;
    const tagId = resolvedParams.id;
    if (!isUuid(tagId)) return NextResponse.json({ error: "Tag not found" }, { status: 404 });
    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const rawBody: unknown = read.body;
    const { name, color } = rawBody as Record<string, any>;

    // Only the fields sent are written, so a colour change cannot undo a concurrent rename.
    if (name === undefined && !color) {
      return NextResponse.json({ error: 'Tag name or color is required' }, { status: 400 });
    }
    if (name !== undefined && (!name || typeof name !== 'string')) {
      return NextResponse.json({ error: 'Tag name is required' }, { status: 400 });
    }

    // Check if the tag exists AND belongs to current org/project
    const existingTag = await db
      .select()
      .from(tags)
      .where(and(
        eq(tags.id, tagId),
        eq(tags.organizationId, organizationId),
        eq(tags.projectId, project.id)
      ))
      .limit(1);

    if (existingTag.length === 0) {
      return NextResponse.json({ error: 'Tag not found' }, { status: 404 });
    }

    // Same rules as create, checked only on a rename so older tags outside them (or legacy case-twins) can still change color.
    if (name !== undefined && name.trim() !== existingTag[0].name) {
      const nameError = tagNameError(name.trim());
      if (nameError) return NextResponse.json({ error: nameError }, { status: 400 });

      // Check if another tag with the same name exists in the same project (case-insensitively, as requirement tags are matched)
      const duplicateTag = await db
        .select()
        .from(tags)
        .where(and(
          eq(sql`lower(${tags.name})`, name.trim().toLowerCase()),
          ne(tags.id, tagId),
          eq(tags.organizationId, organizationId),
          eq(tags.projectId, project.id)
        ))
        .limit(1);

      if (duplicateTag.length > 0) {
        return NextResponse.json({ error: 'Tag with this name already exists' }, { status: 409 });
      }
    }

    // Same exemption for an unchanged legacy color (for example "red"), so it cannot block a rename.
    if (color !== existingTag[0].color) {
      const colorError = tagColorError(color);
      if (colorError) return NextResponse.json({ error: colorError }, { status: 400 });
    }

    // Update the tag
    const [updatedTag] = await db
      .update(tags)
      .set({
        ...(name !== undefined && { name: name.trim() }),
        ...(color && { color }),
        updatedAt: new Date(),
      })
      .where(eq(tags.id, tagId))
      .returning();
    // Deleted since it was read above.
    if (!updatedTag) return NextResponse.json({ error: 'Tag not found' }, { status: 404 });

    const { name: previousTagName, color: previousColor } = existingTag[0];
    if (updatedTag.name !== previousTagName || updatedTag.color !== previousColor) {
      await logAuditEvent({
        userId: context.userId,
        organizationId,
        action: 'tag_updated',
        resource: 'tag',
        resourceId: tagId,
        metadata: { tagName: updatedTag.name, previousTagName, color: updatedTag.color, previousColor, projectId: project.id, projectName: project.name },
        success: true,
      });
    }
    return NextResponse.json(updatedTag);
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    if (isTagNameConflict(error)) {
      return NextResponse.json({ error: 'Tag with this name already exists' }, { status: 409 });
    }
    logger.error({ err: error }, 'Error updating tag');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
} 