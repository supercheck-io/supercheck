import { and, desc, eq, gt, ne } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

import { MOBILE_ALERT_LEVELS, mobileDevices, session, type MobileDevice } from "@/db/schema";
import { isMobileAppEnabled } from "@/lib/mobile/enabled";
import { mobileSessionExpiry } from "@/lib/mobile/sign-in";
import { getCachedAuthSession } from "@/lib/session-cache";
import { db } from "@/utils/db";

export const PUSH_TOKEN = /^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]{10,100}\]$/;
const MAX_PROJECT_LEVELS = 200;

function isTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const minuteOfDay = z.number().int().min(0).max(1439);

/** What the phone may change about itself. Unknown keys are refused. */
export const deviceUpdateSchema = z
  .object({
    appVersion: z.string().trim().max(32),
    pushToken: z.string().regex(PUSH_TOKEN).nullable(),
    // Sent with the push token: a name this server does not know is left out, so the last one stays and the phone still gets connected. "GMT+05:30" is "+05:30" here.
    timezone: z.string().max(64).transform((zone) => zone.replace(/^GMT(?=[+-]\d{2}:\d{2}$)/, "")).refine(isTimeZone).optional().catch(undefined),
    breakThrough: z.boolean(),
    criticalAllowed: z.boolean(),
    jobFailures: z.boolean(),
    hideDetails: z.boolean(),
    quietHours: z.boolean(),
    quietStart: minuteOfDay,
    quietEnd: minuteOfDay,
    projectLevels: z
      .record(z.uuid(), z.enum(MOBILE_ALERT_LEVELS))
      .refine((levels) => Object.keys(levels).length <= MAX_PROJECT_LEVELS, "Too many projects"),
  })
  .partial()
  .strict();
export type DeviceUpdate = z.infer<typeof deviceUpdateSchema>;

/** Settings the app shows. The push token stays on the server; the app only needs to know there is one. */
export function deviceForApp(device: MobileDevice) {
  return {
    id: device.id,
    name: device.name,
    pushEnabled: device.pushToken !== null,
    breakThrough: device.breakThrough,
    jobFailures: device.jobFailures,
    hideDetails: device.hideDetails,
    quietHours: device.quietHours,
    quietStart: device.quietStart,
    quietEnd: device.quietEnd,
    timezone: device.timezone,
    projectLevels: device.projectLevels,
    lastPushAt: device.lastPushAt,
  };
}

/** The phone behind this request, or the response to send when the session is missing or not a phone's. */
export async function requireMobileDevice(): Promise<{ device: MobileDevice; user: { id: string; name: string; email: string } } | NextResponse> {
  const current = await getCachedAuthSession();
  if (!current) return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  const [row] = await db
    .select({ device: mobileDevices })
    .from(mobileDevices)
    .innerJoin(session, eq(session.id, mobileDevices.sessionId))
    .where(eq(session.token, current.session.token))
    .limit(1);
  if (!row) return NextResponse.json({ error: "This endpoint is for the mobile app", code: "NOT_A_PHONE" }, { status: 403 });
  // The app was turned off on this server after the phone signed in. Left signed in, it would look connected and never ring.
  if (!isMobileAppEnabled()) {
    await revokeDevice(current.user.id, row.device.id);
    return NextResponse.json({ error: "The mobile app is turned off on this server" }, { status: 401 });
  }
  return { device: row.device, user: { id: current.user.id, name: current.user.name, email: current.user.email } };
}

/** Saves the phone's settings and keeps it signed in: called every time the app opens. */
export async function updateDevice(device: MobileDevice, update: DeviceUpdate, now = new Date()): Promise<MobileDevice | null> {
  return db.transaction(async (tx) => {
    // Only a live session is extended: a suspension that lands during this request must hold.
    const [live] = await tx.update(session).set({ expiresAt: mobileSessionExpiry(now), updatedAt: now }).where(and(eq(session.id, device.sessionId), gt(session.expiresAt, now))).returning({ id: session.id });
    if (!live) return null;
    // One phone, one token: after a reinstall or a change of account the old row must not ring the same phone.
    if (update.pushToken) {
      await tx.update(mobileDevices).set({ pushToken: null }).where(and(eq(mobileDevices.pushToken, update.pushToken), ne(mobileDevices.id, device.id)));
    }
    const [saved] = await tx.update(mobileDevices).set({ ...update, lastSeenAt: now }).where(eq(mobileDevices.id, device.id)).returning();
    return saved ?? null;
  });
}

/** The person's own phones, for the web app. */
export async function listDevices(userId: string, now = new Date()) {
  return db
    .select({
      id: mobileDevices.id,
      name: mobileDevices.name,
      platform: mobileDevices.platform,
      appVersion: mobileDevices.appVersion,
      pushToken: mobileDevices.pushToken,
      lastSeenAt: mobileDevices.lastSeenAt,
      lastPushAt: mobileDevices.lastPushAt,
      createdAt: mobileDevices.createdAt,
    })
    .from(mobileDevices)
    .innerJoin(session, eq(session.id, mobileDevices.sessionId))
    .where(and(eq(mobileDevices.userId, userId), gt(session.expiresAt, now)))
    .orderBy(desc(mobileDevices.lastSeenAt))
    .limit(50)
    .then((rows) => rows.map(({ pushToken, ...row }) => ({ ...row, pushEnabled: pushToken !== null })));
}

/** Signs one of the person's phones out. False when it is not theirs or already gone. */
export async function revokeDevice(userId: string, deviceId: string): Promise<boolean> {
  const [device] = await db
    .select({ sessionId: mobileDevices.sessionId })
    .from(mobileDevices)
    .where(and(eq(mobileDevices.id, deviceId), eq(mobileDevices.userId, userId)))
    .limit(1);
  if (!device) return false;
  await db.delete(session).where(and(eq(session.id, device.sessionId), eq(session.userId, userId)));
  return true;
}
