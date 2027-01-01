import { logAuditEvent } from "@/lib/audit-logger";
import { NextRequest, NextResponse } from "next/server";
import { duplicateNameError } from "@/lib/name-conflict";
import { NameConflictError, rethrowNameConflict } from "@/lib/name-conflict-error";
import { isTestPriority, MAX_DESCRIPTION_LENGTH, MAX_SCRIPT_BODY_BYTES, MAX_SCRIPT_LENGTH } from "@/lib/validations/common";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { db } from "@/utils/db";
import { tests, testTags, tags } from "@/db/schema";
import { desc, eq, and, inArray, ilike, count } from "drizzle-orm";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { subscriptionService, SubscriptionAccessDeniedError } from "@/lib/services/subscription-service";
import type { TestType } from "@/db/schema/types";
import { validateTestScript, normalizeTestType, parseTestType, isTestTypeOmitted, INVALID_TEST_TYPE_MESSAGE } from "@/lib/script-type-validator";
import { decodeStoredTestScript, encodeStoredTestScript } from "@/lib/test-script";
import { loadCreators } from "@/lib/creators";
import { loadTestFlakyStats } from "@/lib/test-flaky-rate";
import { loadTestLastResults } from "@/lib/test-last-result";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
/**
 * GET /api/tests
 *
 * Fetches tests with optional pagination and filtering.
 *
 * Query Parameters:
 * - includeScript: boolean (default: false) - Include decoded script content in response
 * - limit: number (default: 200, max: 1000) - Number of tests to return
 * - page: number (default: 1) - Page number for pagination
 * - search: string (optional) - Search filter for test title
 * - type: string (optional) - Filter by test type
 *
 * PERFORMANCE OPTIMIZATION:
 * By default, script content is excluded from the response to reduce payload size.
 * For 200 tests with scripts, this can reduce response size from several MB to ~50KB.
 * Use ?includeScript=true only when script content is needed (e.g., Playground).
 */
export async function GET(request: NextRequest) {
  try {
    const context = await requireAuthContext();

    // Use current project context - no need for query params or fallbacks
    const targetProjectId = context.project.id;

    // PERFORMANCE: Use checkPermissionWithContext to avoid 5-8 duplicate DB queries
    const canView = checkPermissionWithContext("test", "view", context);

    if (!canView) {
      return NextResponse.json(
        { error: "Insufficient permissions" },
        { status: 403 }
      );
    }

    // Parse query parameters for pagination and filtering
    const { searchParams } = new URL(request.url);
    const includeScript = searchParams.get("includeScript") === "true";
    // A non-numeric value (?limit=abc) would otherwise become NaN and fail in Postgres with a 500.
    const safeInt = (value: string | null, fallback: number) => {
      const parsed = Number.parseInt(value ?? "", 10);
      return Number.isSafeInteger(parsed) ? parsed : fallback;
    };
    const limitParam = safeInt(searchParams.get("limit"), 200);
    const pageParam = safeInt(searchParams.get("page"), 1);
    const searchQuery = searchParams.get("search") || "";
    const typeFilter = searchParams.get("type") || "";
    const priorityFilter = searchParams.get("priority");

    if (priorityFilter !== null && !isTestPriority(priorityFilter)) {
      return NextResponse.json(
        { error: "Priority must be one of: low, medium, high" },
        { status: 400 }
      );
    }

    // Validate and constrain pagination params
    const limit = Math.min(Math.max(1, limitParam), 1000); // 1-1000
    const page = Math.max(1, pageParam);
    const offset = (page - 1) * limit;

    // Build where conditions
    const whereConditions = [
      eq(tests.projectId, targetProjectId),
      eq(tests.organizationId, context.organizationId),
    ];

    // Add search filter if provided (search by title)
    if (searchQuery.trim()) {
      // Escape LIKE wildcards so the search is a literal, case-insensitive substring match.
      whereConditions.push(ilike(tests.title, `%${searchQuery.trim().replace(/[\\%_]/g, "\\$&")}%`));
    }

    // Add type filter if provided
    if (typeFilter.trim()) {
      const filterType = parseTestType(typeFilter);
      if (!filterType) {
        return NextResponse.json({ error: INVALID_TEST_TYPE_MESSAGE }, { status: 400 });
      }
      whereConditions.push(eq(tests.type, filterType));
    }

    if (isTestPriority(priorityFilter)) {
      whereConditions.push(eq(tests.priority, priorityFilter));
    }

    // Get total count for pagination (parallel with main query)
    const [countResult, allTests] = await Promise.all([
      db
        .select({ count: count() })
        .from(tests)
        .where(and(...whereConditions)),
      db
        .select()
        .from(tests)
        .where(and(...whereConditions))
        .orderBy(desc(tests.createdAt), desc(tests.id))
        .limit(limit)
        .offset(offset),
    ]);

    const totalCount = countResult[0]?.count || 0;
    const totalPages = Math.ceil(totalCount / limit);

    // Get tags for tests in this project only
    const testIds = allTests.map((test) => test.id);
    const allTestTags =
      testIds.length > 0
        ? await db
            .select({
              testId: testTags.testId,
              tagId: tags.id,
              tagName: tags.name,
              tagColor: tags.color,
            })
            .from(testTags)
            .innerJoin(tags, eq(testTags.tagId, tags.id))
            .where(inArray(testTags.testId, testIds))
        : [];

    // Group tags by test ID
    const testTagsMap = new Map<
      string,
      Array<{ id: string; name: string; color: string | null }>
    >();
    allTestTags.forEach(({ testId, tagId, tagName, tagColor }) => {
      if (!testTagsMap.has(testId)) {
        testTagsMap.set(testId, []);
      }
      testTagsMap.get(testId)!.push({
        id: tagId,
        name: tagName,
        color: tagColor,
      });
    });

    // Only the Tests table asks for these (?include=flaky,lastResult); the prefetch and the pickers skip the queries.
    // Best effort: a failed query must not take the list down, so its fields are null ("unavailable").
    const include = (searchParams.get("include") ?? "").split(",");
    const optional = <T>(name: string, label: string, load: () => Promise<T>): Promise<T | null> | undefined =>
      include.includes(name)
        ? load().catch((error) => {
            console.error(`Error loading ${label}:`, error);
            return null;
          })
        : undefined;
    const may = (resource: "job" | "run" | "monitor") => checkPermissionWithContext(resource, "view", context);
    const [creatorOf, flakyStats, lastResults] = await Promise.all([
      loadCreators(allTests.map((test) => test.createdByUserId)),
      optional("flaky", "flaky stats", () => loadTestFlakyStats(targetProjectId, testIds)),
      optional("lastResult", "last results", () =>
        loadTestLastResults({ organizationId: context.organizationId, projectId: targetProjectId }, testIds, {
          viewJobs: may("job"),
          viewRuns: may("run"),
          viewMonitors: may("monitor"),
        })),
    ]);

    // Map the database results to the expected format
    // PERFORMANCE OPTIMIZATION: Only decode scripts when explicitly requested
    // This significantly reduces payload size for list views (KB vs MB)
    const formattedTests = await Promise.all(
      allTests.map(async (test) => {
        // Only decode and include script if explicitly requested
        const script =
          includeScript && test.script
            ? decodeStoredTestScript(test.script)
            : undefined;

        return {
          id: test.id,
          name: test.title, // Frontend expects 'name', map from 'title' for compatibility
          title: test.title,
          description: test.description,
          priority: test.priority,
          type: test.type,
          // Only include script field when requested (reduces payload significantly)
          ...(includeScript && { script }),
          tags: testTagsMap.get(test.id) || [], // Include tags
          ...(flakyStats !== undefined && {
            flakyRuns: flakyStats ? (flakyStats.get(test.id)?.flakyRuns ?? 0) : null,
            flakyWindowRuns: flakyStats ? (flakyStats.get(test.id)?.runs ?? 0) : null,
          }),
          ...(lastResults !== undefined && { lastResult: lastResults?.get(test.id) ?? null }),
          ...creatorOf(test.createdByUserId),
          createdAt: test.createdAt
            ? new Date(test.createdAt).toISOString()
            : null,
          updatedAt: test.updatedAt
            ? new Date(test.updatedAt).toISOString()
            : null,
        };
      })
    );

    // Return standardized response format for React Query hooks
    return NextResponse.json({
      data: formattedTests,
      pagination: {
        total: totalCount,
        page,
        limit,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error fetching tests:", error);

    // Return more detailed error information in development
    const isDevelopment = process.env.NODE_ENV === "development";

    return NextResponse.json(
      {
        error: "Failed to fetch tests",
        details: isDevelopment ? (error as Error).message : undefined,
      },
      { status: 500 }
    );
  }
}

// Matches the tests.title varchar(255) column.
const MAX_TITLE_LENGTH = 255;

export async function POST(request: NextRequest) {
  try {
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;

    // SECURITY: Validate subscription before allowing test creation
    await subscriptionService.blockUntilSubscribed(context.organizationId);
    await subscriptionService.requireValidPolarCustomer(context.organizationId);

    // Authorize before spending CPU on script validation.
    // PERFORMANCE: Use checkPermissionWithContext to avoid duplicate DB queries
    const canCreate = checkPermissionWithContext("test", "create", context);

    if (!canCreate) {
      return await permissionDeniedResponse(context.organizationId, "Insufficient permissions to create tests");
    }

    const read = await readJsonBody(request, MAX_SCRIPT_BODY_BYTES);
    if (read instanceof NextResponse) return read;
    const body = read.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const { description, priority, type, script } = body;
    const title = typeof body.title === "string" ? body.title.trim() : body.title;

    // Validate required fields
    if (!title) {
      return NextResponse.json(
        { error: "Test title is required" },
        { status: 400 }
      );
    }

    if (typeof title !== "string" || [...title].length > MAX_TITLE_LENGTH) {
      return NextResponse.json(
        { error: `Title must be 1-${MAX_TITLE_LENGTH} characters` },
        { status: 400 }
      );
    }

    if (
      description !== undefined &&
      description !== null &&
      (typeof description !== "string" ||
        description.length > MAX_DESCRIPTION_LENGTH)
    ) {
      return NextResponse.json(
        { error: `Description must be a string up to ${MAX_DESCRIPTION_LENGTH} characters` },
        { status: 400 }
      );
    }

    if (priority !== undefined && !isTestPriority(priority)) {
      return NextResponse.json(
        { error: "Priority must be one of: low, medium, high" },
        { status: 400 }
      );
    }

    if (script !== undefined && script !== null && typeof script !== "string") {
      return NextResponse.json({ error: "Script must be a string" }, { status: 400 });
    }

    if (typeof script === "string" && script.length > MAX_SCRIPT_LENGTH) {
      return NextResponse.json(
        { error: `Script cannot exceed ${MAX_SCRIPT_LENGTH} characters` },
        { status: 413 }
      );
    }

    if (!isTestTypeOmitted(type) && !parseTestType(type)) {
      return NextResponse.json({ error: INVALID_TEST_TYPE_MESSAGE }, { status: 400 });
    }
    const resolvedType: TestType = normalizeTestType(type);

    // Validate script-type compatibility if a script is provided
    if (typeof script === "string" && script.length > 0) {
      // Decode base64 if needed for validation
      const decodedScript = decodeStoredTestScript(script);
      const typeValidation = validateTestScript(decodedScript, resolvedType);
      if (!typeValidation.valid) {
        return NextResponse.json(
          {
            error: typeValidation.error,
            suggestedType: typeValidation.suggestedType,
          },
          { status: 400 }
        );
      }
    }

    // Use current project context
    const targetProjectId = context.project.id;
    const nameError = await duplicateNameError("test", targetProjectId, title);
    if (nameError) return NextResponse.json({ error: nameError }, { status: 409 });

    // Create the test
    const [newTest] = await db
      .insert(tests)
      .values({
        title,
        description: description || null,
        priority: priority || "medium",
        type: resolvedType,
        script: encodeStoredTestScript(typeof script === "string" ? script : ""),
        projectId: targetProjectId,
        organizationId: context.organizationId,
        createdByUserId: context.userId,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning()
      .catch(rethrowNameConflict("test", title));

    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: "test_created",
      resource: "test",
      resourceId: newTest.id,
      metadata: { testTitle: newTest.title, testType: newTest.type, testPriority: newTest.priority, projectId: targetProjectId },
      success: true,
    });

    return NextResponse.json(
      {
        success: true,
        test: {
          id: newTest.id,
          title: newTest.title,
          description: newTest.description,
          priority: newTest.priority,
          type: newTest.type,
          script: decodeStoredTestScript(newTest.script),
          projectId: newTest.projectId,
          organizationId: newTest.organizationId,
          createdAt: newTest.createdAt ? newTest.createdAt.toISOString() : null,
          updatedAt: newTest.updatedAt ? newTest.updatedAt.toISOString() : null,
          tags: [],
        },
      },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof NameConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    if (error instanceof SubscriptionAccessDeniedError) {
      return NextResponse.json(
        { error: error.message, code: error.reason },
        { status: 402 }
      );
    }
    console.error("Error creating test:", error);

    const isDevelopment = process.env.NODE_ENV === "development";

    return NextResponse.json(
      {
        error: "Failed to create test",
        details: isDevelopment ? (error as Error).message : undefined,
      },
      { status: 500 }
    );
  }
}
