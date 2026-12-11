import { isCloudHosted } from "@/lib/feature-flags";

/**
 * Whether a user's stored role grants super-admin power. On Cloud a super admin holds power over every
 * customer, so the role counts only with two-factor on; without it the account acts as a normal user and
 * can still turn two-factor on in Account → Security. Self-hosted installs keep the plain role check.
 */
export function hasSuperAdminPower(role: string | null | undefined, twoFactorEnabled: boolean | null | undefined): boolean {
  return role === "super_admin" && (!isCloudHosted() || twoFactorEnabled === true);
}
