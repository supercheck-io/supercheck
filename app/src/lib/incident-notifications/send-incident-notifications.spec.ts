/** @jest-environment node */
const incident: Record<string, unknown> = {
  id: "incident-1",
  statusPageId: "page-1",
  name: "Outage",
  status: "investigating",
  impact: "major",
  body: "Down",
  deliverNotifications: true,
  createdAt: new Date(),
};
const maintenanceWindow: { cancelledAt: Date | null } = { cancelledAt: null };
const statusPage: Record<string, unknown> = { id: "page-1", status: "published", name: "Acme internal", headline: "Acme Status", subdomain: "acme", language: "en", allowEmailSubscribers: true };

jest.mock("@/utils/db", () => ({
  db: {
    query: {
      incidents: { findFirst: jest.fn(async () => incident) },
      statusPages: { findFirst: jest.fn(async () => statusPage) },
      incidentComponents: { findMany: jest.fn(async () => []) },
      maintenanceWindows: { findFirst: jest.fn(async () => maintenanceWindow) },
    },
  },
}));
jest.mock("./resolve-subscribers", () => ({ resolveSubscribers: jest.fn() }));
jest.mock("@/lib/email-renderer", () => ({
  renderIncidentNotificationEmail: jest.fn(async () => ({ subject: "s", text: "t", html: "h" })),
}));
const sendEmail = jest.fn(async () => ({ success: true }));
jest.mock("@/lib/email-service", () => ({
  EmailService: { getInstance: () => ({ sendEmail }) },
}));

import { renderIncidentNotificationEmail } from "@/lib/email-renderer";
import { resolveSubscribers } from "./resolve-subscribers";
import { sendIncidentNotifications } from "./send-incident-notifications";

const KEY = "test-secret-encryption-key-0123456789abcdef";
const ID = "11111111-1111-4111-8111-111111111111";
const base = { email: "a@example.test", verifiedAt: new Date(), quarantinedAt: null, purgeAt: null };
const original = process.env.SECRET_ENCRYPTION_KEY;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  process.env.NEXT_PUBLIC_APP_URL = "https://app.example.com";
});
afterEach(() => {
  if (original === undefined) delete process.env.SECRET_ENCRYPTION_KEY;
  else process.env.SECRET_ENCRYPTION_KEY = original;
});

const urlSent = (call = 0) => jest.mocked(renderIncidentNotificationEmail).mock.calls[call][0].unsubscribeUrl;
const headersSent = (call = 0) =>
  (sendEmail.mock.calls[call] as unknown as [{ headers?: Record<string, string> }])[0].headers;

it("uses a signed link when the key is set", async () => {
  process.env.SECRET_ENCRYPTION_KEY = KEY;
  jest.mocked(resolveSubscribers).mockResolvedValue([{ ...base, id: ID }] as never);
  const result = await sendIncidentNotifications("incident-1", "page-1");
  expect(result.sentCount).toBe(1);
  expect(urlSent()).toMatch(new RegExp(`/status/unsubscribe/${ID}\\.[A-Za-z0-9_-]{43}$`));
  // Header carries the same signed token as the rendered link, on the API route.
  expect(headersSent()?.["List-Unsubscribe"]).toBe(
    `<${String(urlSent()).replace("/status/unsubscribe/", "/api/status-pages/unsubscribe/")}>`,
  );
  expect(console.warn).not.toHaveBeenCalled();
});

it("links the email button to the public incident page (F8)", async () => {
  process.env.SECRET_ENCRYPTION_KEY = KEY;
  jest.mocked(resolveSubscribers).mockResolvedValue([{ ...base, id: ID }] as never);
  await sendIncidentNotifications("incident-1", "page-1");
  const params = jest.mocked(renderIncidentNotificationEmail).mock.calls[0][0] as { incidentUrl?: string; statusPageUrl: string };
  expect(params.incidentUrl).toBe(`${params.statusPageUrl.replace(/\/+$/, "")}/incidents/incident-1`);
  expect(params.incidentUrl).toMatch(/^https?:\/\//);
});

it("passes the maintenance window, formatted in the page's time zone, for a scheduled notice (F1)", async () => {
  process.env.SECRET_ENCRYPTION_KEY = KEY;
  jest.mocked(resolveSubscribers).mockResolvedValue([{ ...base, id: ID }] as never);
  Object.assign(incident, {
    status: "scheduled",
    scheduledFor: new Date("2026-11-24T02:00:00Z"),
    scheduledUntil: new Date("2026-11-24T04:00:00Z"),
  });
  statusPage.timezone = "Asia/Kolkata";
  try {
    await sendIncidentNotifications("incident-1", "page-1");
    const params = jest.mocked(renderIncidentNotificationEmail).mock.calls[0][0] as { scheduledWindow?: string; incidentStatus: string };
    expect(params.incidentStatus).toBe("scheduled");
    // 02:00 UTC is 07:30 in India.
    expect(params.scheduledWindow).toMatch(/7:30.*9:30.*GMT\+5:30/);
  } finally {
    Object.assign(incident, { status: "investigating", scheduledFor: null, scheduledUntil: null });
    delete statusPage.timezone;
  }
});

it("marks a maintenance window as maintenance (scheduled, in progress, completed) and an incident as not", async () => {
  process.env.SECRET_ENCRYPTION_KEY = KEY;
  jest.mocked(resolveSubscribers).mockResolvedValue([{ ...base, id: ID }] as never);
  const sent = () => {
    const calls = jest.mocked(renderIncidentNotificationEmail).mock.calls;
    return calls[calls.length - 1][0] as { maintenance?: boolean };
  };
  try {
    for (const status of ["scheduled", "monitoring", "resolved"]) {
      Object.assign(incident, { status, scheduledFor: new Date("2026-11-24T02:00:00Z"), scheduledUntil: new Date("2026-11-24T04:00:00Z") });
      await sendIncidentNotifications("incident-1", "page-1");
      expect(sent().maintenance).toBe(true);
    }
    Object.assign(incident, { status: "investigating", scheduledFor: null, scheduledUntil: null });
    await sendIncidentNotifications("incident-1", "page-1");
    expect(sent().maintenance).toBe(false);
  } finally {
    Object.assign(incident, { status: "investigating", scheduledFor: null, scheduledUntil: null });
  }
});

it("tells subscribers a cancelled maintenance was cancelled, not resolved; completed maintenance stays resolved", async () => {
  process.env.SECRET_ENCRYPTION_KEY = KEY;
  jest.mocked(resolveSubscribers).mockResolvedValue([{ ...base, id: ID }] as never);
  const sentStatus = () => {
    const calls = jest.mocked(renderIncidentNotificationEmail).mock.calls;
    return (calls[calls.length - 1][0] as { incidentStatus: string }).incidentStatus;
  };
  const cancelledAt = new Date("2026-11-24T01:00:00Z");
  try {
    Object.assign(incident, { status: "resolved", maintenanceWindowId: "window-1", scheduledFor: new Date("2026-11-24T02:00:00Z"), resolvedAt: cancelledAt });
    maintenanceWindow.cancelledAt = cancelledAt;
    await sendIncidentNotifications("incident-1", "page-1");
    expect(sentStatus()).toBe("cancelled");
    // An earlier occurrence, resolved before the series was cancelled, completed normally.
    incident.resolvedAt = new Date("2026-11-23T04:00:00Z");
    await sendIncidentNotifications("incident-1", "page-1");
    expect(sentStatus()).toBe("resolved");
    // A running occurrence of a series, ended by the cancel, completed rather than being cancelled.
    Object.assign(incident, { resolvedAt: cancelledAt, scheduledFor: new Date("2026-11-24T00:30:00Z") });
    await sendIncidentNotifications("incident-1", "page-1");
    expect(sentStatus()).toBe("resolved");
    maintenanceWindow.cancelledAt = null;
    await sendIncidentNotifications("incident-1", "page-1");
    expect(sentStatus()).toBe("resolved");
  } finally {
    Object.assign(incident, { status: "investigating", maintenanceWindowId: null, scheduledFor: null, resolvedAt: null });
    maintenanceWindow.cancelledAt = null;
  }
});

it("tells subscribers a started maintenance is under maintenance, and leaves an incident being monitored as it is", async () => {
  process.env.SECRET_ENCRYPTION_KEY = KEY;
  jest.mocked(resolveSubscribers).mockResolvedValue([{ ...base, id: ID }] as never);
  try {
    for (const [scheduledFor, expected] of [[new Date("2026-11-24T02:00:00Z"), "under_maintenance"], [null, "monitoring"]] as const) {
      Object.assign(incident, { status: "monitoring", scheduledFor });
      await sendIncidentNotifications("incident-1", "page-1");
      expect(renderIncidentNotificationEmail).toHaveBeenLastCalledWith(expect.objectContaining({ incidentStatus: expected }));
    }
  } finally {
    Object.assign(incident, { status: "investigating", scheduledFor: null });
  }
});

describe("without SECRET_ENCRYPTION_KEY", () => {
  beforeEach(() => {
    delete process.env.SECRET_ENCRYPTION_KEY;
  });

  it("sends nothing, because every subscriber email needs a working unsubscribe link, and logs an error (F11)", async () => {
    jest.mocked(resolveSubscribers).mockResolvedValue([
      { ...base, id: ID },
      { ...base, id: "22222222-2222-4222-8222-222222222222", email: "b@example.test" },
    ] as never);
    const result = await sendIncidentNotifications("incident-1", "page-1");
    expect(result).toMatchObject({ success: false, sentCount: 0 });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(jest.mocked(console.error).mock.calls[0][0]).toContain("SECRET_ENCRYPTION_KEY");
  });
});

it("sends a maintenance reminder as a scheduled maintenance notice carrying the reminder text and the window", async () => {
  process.env.SECRET_ENCRYPTION_KEY = KEY;
  jest.mocked(resolveSubscribers).mockResolvedValue([{ ...base, id: ID }] as never);
  Object.assign(incident, { status: "scheduled", scheduledFor: new Date("2026-11-24T02:00:00Z"), scheduledUntil: new Date("2026-11-24T04:00:00Z") });
  try {
    const body = "Reminder: scheduled maintenance starts in 24 hours.";
    await sendIncidentNotifications("incident-1", "page-1", { id: "update-1", status: "scheduled", body, deliverNotifications: true, createdAt: new Date() });
    const params = jest.mocked(renderIncidentNotificationEmail).mock.calls[0][0] as { incidentDescription: string; incidentStatus: string; maintenance: boolean; scheduledWindow?: string };
    expect(params).toMatchObject({ incidentDescription: body, incidentStatus: "scheduled", maintenance: true });
    expect(params.scheduledWindow).toBeTruthy();
    expect(sendEmail).toHaveBeenCalledTimes(1);
  } finally {
    Object.assign(incident, { status: "investigating", scheduledFor: null, scheduledUntil: null });
  }
});
