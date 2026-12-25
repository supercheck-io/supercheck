/** @jest-environment node */
const mockStartReminders = jest.fn();
jest.mock("@/lib/sentry-gate", () => ({ getSentryDsn: () => undefined }));
jest.mock("@/lib/mcp/cleanup", () => ({ initializeMcpOAuthCleanup: jest.fn() }));
jest.mock("@/lib/feature-flags", () => ({ validatePolarConfig: jest.fn() }));
jest.mock("@/lib/job-scheduler", () => ({
  startJobScheduleRepair: jest.fn(),
  // Redis is down: its client queues commands and retries for ever.
  initializeJobSchedulers: jest.fn(() => new Promise(() => {})),
}));
jest.mock("@/lib/sre/incident-renotify", () => ({ startIncidentReminders: () => mockStartReminders() }));

import { register } from "./instrumentation";

it("starts incident reminders and escalation even when a pod boots while Redis is down", async () => {
  const runtime = process.env.NEXT_RUNTIME;
  process.env.NEXT_RUNTIME = "nodejs";
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    void register();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockStartReminders).toHaveBeenCalledTimes(1);
  } finally {
    if (runtime === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = runtime;
  }
});
