/** Invitations one user may send per hour (INVITE_RATE_LIMIT_MAX, default 10). Server only. */
export function getInviteRateLimitMax(): number {
  const configured = Number.parseInt(process.env.INVITE_RATE_LIMIT_MAX ?? "10", 10);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : 10;
}
