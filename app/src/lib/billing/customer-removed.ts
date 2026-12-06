import { NextResponse } from "next/server";

/** Polar answers 404 for a customer that was deleted there (by support or a privacy request). */
export const isCustomerGone = (error: unknown) =>
  !!error && typeof error === "object" && (error as { statusCode?: unknown }).statusCode === 404;

/** Polar soft-deletes customers, so the state read may answer 200 with deleted_at set instead of 404. */
export const isCustomerStateGone = (state: { deleted_at?: string | null }) => !!state.deleted_at;

/**
 * The stored customer was deleted in Polar. Its id stays on the organization as the audit trail, so only support
 * links a new customer, after confirming the deletion was not meant to end billing for good.
 */
export const customerRemovedResponse = () => {
  // Status only: a wrong token or sandbox/production mix-up would 404 every customer, so keep a signal.
  console.warn("[Billing] Billing provider has no live record of the stored customer (404 or deleted_at set)");
  return NextResponse.json(
    { error: "This organization's billing account was removed. Contact support at hello@supercheck.io to set up billing again.", code: "billing_customer_removed" },
    { status: 409 },
  );
};
