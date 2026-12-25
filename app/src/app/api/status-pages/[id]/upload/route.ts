import { isUuid } from "@/lib/uuid";
import { NextResponse } from "next/server";
import { DeleteObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { createS3Client } from "@/lib/s3-client";
import { generateProxyUrl } from "@/lib/asset-proxy";
import { db } from "@/utils/db";
import { statusPages } from "@/db/schema";
import { eq, and } from "drizzle-orm";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { isOrgPendingDeletionError, pendingDeletionResponse } from "@/lib/deletion/org-state";
import { v4 as uuidv4 } from "uuid";
import { pruneStatusPageLogosQuietly } from "@/lib/status-page-assets";
import { sniffImageType } from "@/lib/image-sniff";
import { apiKeyRateLimiter, createRateLimitHeaders } from "@/lib/api-key-rate-limiter";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";

const s3Client = createS3Client();

// Use dedicated status page bucket
const BUCKET_NAME =
  process.env.S3_STATUS_BUCKET_NAME || "status-page-artifacts";
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB
const UPLOAD_RATE_LIMIT = { enabled: true, timeWindow: 600, maxRequests: 30 };
const ALLOWED_TYPES = [
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/svg+xml",
  "image/webp",
];

type UploadType = "favicon" | "logo" | "cover";


interface RouteContext {
  params: Promise<{
    id: string;
  }>;
}

export async function POST(request: Request, context: RouteContext) {
  try {
    // Await params
    const params = await context.params;
    const statusPageId = params.id;

    // Check authentication and permissions
    const authCtx = await requireAuthContext();
    const { organizationId, project, userId, isCliAuth } = authCtx;
    const originError = requireSessionSameOrigin(request, isCliAuth);
    if (originError) return originError;
    // Context-based check: requirePermissions() reads the cookie session, which CLI bearer callers do not have.
    if (authCtx.orgPendingDeletion) return pendingDeletionResponse();
    if (!checkPermissionWithContext("status_page", "update", authCtx)) {
      return NextResponse.json({ success: false, message: "Insufficient permissions" }, { status: 403 });
    }

    const limit = await apiKeyRateLimiter.checkAndIncrement(`status-page-upload:${userId}`, UPLOAD_RATE_LIMIT);
    if (!limit.allowed) {
      return NextResponse.json(
        { success: false, message: "Too many uploads. Try again later." },
        { status: limit.unavailable ? 503 : 429, headers: createRateLimitHeaders(limit) },
      );
    }

    // Reject oversized bodies before buffering them (multipart overhead allowance included).
    const contentLength = Number(request.headers.get("content-length"));
    if (!contentLength) {
      return NextResponse.json({ success: false, message: "Content-Length required" }, { status: 411 });
    }
    if (contentLength > MAX_FILE_SIZE + 64 * 1024) {
      return NextResponse.json(
        { success: false, message: `File size exceeds ${MAX_FILE_SIZE / 1024 / 1024}MB limit` },
        { status: 413 }
      );
    }

    // Parse FormData
    const formData = await request.formData().catch(() => null);
    if (!formData) {
      return NextResponse.json({ success: false, message: "Send the file as multipart/form-data" }, { status: 400 });
    }
    const file = formData.get("file") as File | null;
    const uploadType = formData.get("type") as UploadType | null;

    if (!file) {
      return NextResponse.json(
        { success: false, message: "No file provided" },
        { status: 400 }
      );
    }

    if (!uploadType || !["favicon", "logo", "cover"].includes(uploadType)) {
      return NextResponse.json(
        { success: false, message: "Invalid upload type" },
        { status: 400 }
      );
    }

    // Validate file size
    if (file.size > MAX_FILE_SIZE) {
      return NextResponse.json(
        {
          success: false,
          message: `File size exceeds ${MAX_FILE_SIZE / 1024 / 1024}MB limit`,
        },
        { status: 400 }
      );
    }

    // Validate file type
    if (!ALLOWED_TYPES.includes(file.type)) {
      return NextResponse.json(
        {
          success: false,
          message:
            "Invalid file type. Only images are allowed (PNG, JPG, GIF, SVG, WebP)",
        },
        { status: 400 }
      );
    }

    // Check if status page exists and belongs to user's org/project
    // SECURITY: Verify ownership to prevent cross-org asset uploads
    if (!isUuid((await context.params).id)) return NextResponse.json({ error: "Status page not found" }, { status: 404 });
    const statusPage = await db.query.statusPages.findFirst({
      where: and(
        eq(statusPages.id, statusPageId),
        eq(statusPages.organizationId, organizationId),
        eq(statusPages.projectId, project.id)
      ),
      columns: { id: true, faviconLogo: true, heroCover: true },
    });

    if (!statusPage) {
      return NextResponse.json(
        { success: false, message: "Status page not found or access denied" },
        { status: 404 }
      );
    }

    // Generate unique filename
    const fileExtension = ({
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/jpg": "jpg",
      "image/gif": "gif",
      "image/svg+xml": "svg",
      "image/webp": "webp",
    } as Record<string, string>)[file.type];
    const uniqueId = uuidv4();
    const fileName = `${uniqueId}.${fileExtension}`;

    // S3 key structure: status-pages/{statusPageId}/{uploadType}/{filename}
    const s3Key = `status-pages/${statusPageId}/${uploadType}/${fileName}`;

    // Convert file to buffer
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const sniffed = sniffImageType(buffer);
    if (!sniffed || sniffed !== (file.type === "image/jpg" ? "image/jpeg" : file.type)) {
      return NextResponse.json(
        { success: false, message: "File content does not match an allowed image type" },
        { status: 400 }
      );
    }

    // Upload to S3
    const uploadCommand = new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: s3Key,
      Body: buffer,
      ContentType: file.type,
      CacheControl: "public, max-age=31536000", // Cache for 1 year
    });

    await s3Client.send(uploadCommand);

    // Update database with S3 key
    const updateData: {
      faviconLogo?: string;
      transactionalLogo?: string;
      heroCover?: string;
      updatedAt: Date;
    } = {
      updatedAt: new Date(),
    };

    // Store S3 key format: bucket/key
    const s3Reference = `${BUCKET_NAME}/${s3Key}`;

    if (uploadType === "favicon") {
      updateData.faviconLogo = s3Reference;
    } else if (uploadType === "logo") {
      updateData.transactionalLogo = s3Reference;
    } else if (uploadType === "cover") {
      updateData.heroCover = s3Reference;
    }

    await db
      .update(statusPages)
      .set(updateData)
      .where(eq(statusPages.id, statusPageId));

    // The replaced image is unreferenced now; best-effort, an orphan only costs storage. A replaced logo is kept
    // (sent emails link to it) and trimmed to the newest few instead.
    const previous = { favicon: statusPage.faviconLogo, logo: null, cover: statusPage.heroCover }[uploadType];
    const ownPrefix = `${BUCKET_NAME}/status-pages/${statusPageId}/`;
    if (previous?.startsWith(ownPrefix) && previous !== s3Reference) {
      await s3Client
        .send(new DeleteObjectCommand({ Bucket: BUCKET_NAME, Key: previous.slice(BUCKET_NAME.length + 1) }))
        .catch((error) => console.error("[STATUS_PAGE] Could not delete replaced image:", error));
    }

    if (uploadType === "logo") await pruneStatusPageLogosQuietly(statusPageId, { current: s3Reference });

    // Generate proxy URL for the response (instead of presigned URL)
    const proxyUrl = generateProxyUrl(s3Reference);

    return NextResponse.json({
      success: true,
      message: "File uploaded successfully",
      url: proxyUrl, // Return proxy URL for immediate display
      s3Key: s3Reference, // Also return the S3 reference
      type: uploadType,
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    if (isOrgPendingDeletionError(error)) return pendingDeletionResponse();
    if (error instanceof Error && error.message.includes("Access denied")) {
      return NextResponse.json({ success: false, message: "Insufficient permissions" }, { status: 403 });
    }
    console.error("[UPLOAD] Error uploading file:", error);

    return NextResponse.json(
      {
        success: false,
        message: "Failed to upload file",
      },
      { status: 500 }
    );
  }
}
