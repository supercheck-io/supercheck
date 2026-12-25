import { logAuditEvent } from "@/lib/audit-logger";
import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/utils/db';
import { tags } from '@/db/schema';
import { eq, and, sql } from 'drizzle-orm';
import { checkPermissionWithContext } from '@/lib/rbac/middleware';
import { requireAuthContext, isAuthError, authErrorStatus } from '@/lib/auth-context';
import { tagNameError, tagColorError, isTagNameConflict } from '@/lib/tag-validation';

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { acquireXactLock, PlanLimitBusyError, projectTagsLockKey } from "@/lib/middleware/plan-limit-lock";
import { readJsonBody } from "@/lib/http/read-capped-json";

export async function GET() {
  try {
    const context = await requireAuthContext();
    
    // PERFORMANCE: Use checkPermissionWithContext to avoid 5-8 duplicate DB queries
    const canView = checkPermissionWithContext('tag', 'view', context);
    
    if (!canView) {
      return NextResponse.json(
        { error: 'Insufficient permissions' },
        { status: 403 }
      );
    }

    // Get tags scoped to the project
    const allTags = await db
      .select()
      .from(tags)
      .where(and(
        eq(tags.organizationId, context.organizationId),
        eq(tags.projectId, context.project.id)
      ))
      .orderBy(tags.name);

    return NextResponse.json(allTags);
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    console.error('Error fetching tags:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;

    // PERFORMANCE: Use checkPermissionWithContext to avoid 5-8 duplicate DB queries
    const canCreate = checkPermissionWithContext('tag', 'create', context);
    
    if (!canCreate) {
      return await permissionDeniedResponse(context.organizationId, 'Insufficient permissions to create tags');
    }

    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const rawBody: unknown = read.body;
    const { name, color } = (rawBody ?? {}) as Record<string, any>;

    if (!name || typeof name !== 'string') {
      return NextResponse.json({ error: 'Tag name is required' }, { status: 400 });
    }

    const trimmedName = name.trim();

    const nameError = tagNameError(trimmedName) ?? tagColorError(color);
    if (nameError) {
      return NextResponse.json({ error: nameError }, { status: 400 });
    }

    // Generate a default color if not provided
    const defaultColors = [
      '#3B82F6', '#10B981', '#F59E0B', '#EF4444', '#8B5CF6',
      '#06B6D4', '#84CC16', '#F97316', '#EC4899', '#6B7280',
      '#14B8A6', '#F472B6', '#A78BFA', '#FB7185', '#FBBF24'
    ];
    const tagColor = color || defaultColors[Math.floor(Math.random() * defaultColors.length)];

    // The duplicate check, the 50-per-project count and the insert run under one project-tag lock (shared with
    // requirement tag sync), so concurrent creates cannot both pass the cap.
    const outcome = await db.transaction(async (tx) => {
      await acquireXactLock(tx, projectTagsLockKey(context.organizationId, context.project.id));

      // Check if tag already exists within the project (case-insensitively, as requirement tags are matched)
      const existingTag = await tx
        .select()
        .from(tags)
        .where(and(
          eq(sql`lower(${tags.name})`, trimmedName.toLowerCase()),
          eq(tags.organizationId, context.organizationId),
          eq(tags.projectId, context.project.id)
        ))
        .limit(1);
      if (existingTag.length > 0) return { status: 409 as const };

      // Check if we've reached the maximum number of tags (50) per project
      const [{ count }] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(tags)
        .where(and(
          eq(tags.organizationId, context.organizationId),
          eq(tags.projectId, context.project.id)
        ));
      if (count >= 50) return { status: 400 as const };

      const [newTag] = await tx
        .insert(tags)
        .values({
          name: trimmedName,
          color: tagColor,
          organizationId: context.organizationId,
          projectId: context.project.id,
          createdByUserId: context.userId,
        })
        .returning();
      return { status: 201 as const, newTag };
    });

    if (outcome.status === 409) {
      return NextResponse.json({ error: 'Tag already exists in this project' }, { status: 409 });
    }
    if (outcome.status === 400) {
      return NextResponse.json({ error: 'Maximum of 50 tags allowed per project' }, { status: 400 });
    }
    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: 'tag_created',
      resource: 'tag',
      resourceId: outcome.newTag.id,
      metadata: { tagName: outcome.newTag.name, projectId: context.project.id, projectName: context.project.name },
      success: true,
    });
    return NextResponse.json(outcome.newTag, { status: 201 });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Authentication required' },
        { status: authErrorStatus(error) }
      );
    }
    if (isTagNameConflict(error)) {
      return NextResponse.json({ error: 'Tag already exists in this project' }, { status: 409 });
    }
    if (error instanceof PlanLimitBusyError) {
      return NextResponse.json(
        { error: 'Another request is updating tags in this project. Please retry.' },
        { status: 503, headers: { 'Retry-After': '2' } }
      );
    }
    console.error('Error creating tag:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
} 