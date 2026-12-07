import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/utils/db";
import { user } from "@/db/schema";
import { requireAdmin } from "@/lib/admin";
import { adminDeniedResponse } from "@/lib/admin-errors";
import { getCurrentUser } from "@/lib/session";
import { logAdminEvent } from "@/lib/audit-logger";
import { checkAdminRateLimit } from "@/lib/session-security";
import { isImpersonatedSession } from "@/lib/rbac/middleware";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { revokeCredentialsAfterPasswordResetSafely } from "@/lib/security/password-reset-cleanup";
import { recordTwoFactorChange, resetTwoFactor } from "@/lib/auth/two-factor";
import { isUuid } from "@/lib/uuid";
import { safeErrorFields } from "@/lib/log-safe-error";

/** Super-admin support reset of a user's two-factor authentication (lost device and backup codes). */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireAdmin();
    const originError = requireSessionSameOrigin(request);
    if (originError) return originError;
    if (await isImpersonatedSession()) {
      return NextResponse.json({ error: "Stop the current impersonation first" }, { status: 400 });
    }
    const admin = await getCurrentUser();
    if (!admin) return NextResponse.json({ error: "Authentication required" }, { status: 401 });
    const { id: rawId } = await params;
    if (!isUuid(rawId)) return NextResponse.json({ error: "User not found" }, { status: 404 });
    // Ids are stored lowercase; compare and clean up with the canonical spelling.
    const id = rawId.toLowerCase();
    if (id === admin.id.toLowerCase()) {
      return NextResponse.json({ error: "Turn off your own two-factor authentication from your account settings" }, { status: 400 });
    }
    const limit = await checkAdminRateLimit(admin.id, "reset_two_factor", 10, 10 * 60 * 1000);
    if (!limit.allowed) return NextResponse.json({ error: "Too many resets. Try again later." }, { status: 429 });

    const [target] = await db
      .select({ id: user.id, email: user.email, name: user.name, role: user.role })
      .from(user)
      .where(eq(user.id, id))
      .limit(1);
    if (!target) return NextResponse.json({ error: "User not found" }, { status: 404 });
    if (target.role === "super_admin") {
      // Removing another super admin's factor needs an admin who has one, so a stolen password-only session cannot do it.
      const [actor] = await db.select({ twoFactorEnabled: user.twoFactorEnabled }).from(user).where(eq(user.id, admin.id)).limit(1);
      if (!actor?.twoFactorEnabled) {
        return NextResponse.json(
          { error: "Turn on two-factor authentication for your own account before resetting another super admin" },
          { status: 403 },
        );
      }
    }
    if (!(await resetTwoFactor(target.id))) {
      return NextResponse.json({ error: "This user does not use two-factor authentication" }, { status: 409 });
    }
    await revokeCredentialsAfterPasswordResetSafely(target.id);
    await logAdminEvent(admin.id, "two_factor_reset", target.id, "user", target.id);
    await recordTwoFactorChange(target, "reset_by_admin", { resetBy: admin.id });
    return NextResponse.json({ success: true });
  } catch (error) {
    const denied = adminDeniedResponse(error);
    if (denied) return denied;
    console.error("Error resetting two-factor authentication:", safeErrorFields(error));
    return NextResponse.json({ error: "Failed to reset two-factor authentication" }, { status: 500 });
  }
}
