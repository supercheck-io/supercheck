import { NextResponse } from "next/server";

/** Polar answers 404 for a customer that was deleted there (by support or a privacy request). */
export const isCustomerGone = (error: unknown) =>
  !!error && typeof error === "object" && (error as { statusCode?: unknown }).statusCode === 404;

/**
 * The stored customer was deleted in Polar. Its id stays on the organization as the audit trail, so only support
 * links a new customer, after confirming the deletion was not meant to end billing for good.
 */
export const customerRemovedResponse = () => {
  // Status only: a wrong token or sandbox/production mix-up would 404 every customer, so keep a signal.
  console.warn("[Billing] Billing provider has no record of the stored customer (status 404)");
  return NextResponse.json(
    { error: "This organization's billing account was removed. Contact support to set up billing again.", code: "billing_customer_removed" },
    { status: 409 },
  );
};
