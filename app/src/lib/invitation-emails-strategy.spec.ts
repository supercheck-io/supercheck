/** @jest-environment node */
const mockReminders = jest.fn();
const mockJoined = jest.fn();
jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/lib/s3-cleanup", () => ({ createS3CleanupService: () => ({}) }));
jest.mock("@/lib/monitor-aggregation-service", () => ({ monitorAggregationService: {} }));
jest.mock("@/lib/invitation-emails", () => ({ sendInvitationReminders: () => mockReminders(), sendJoinedNotes: () => mockJoined() }));
import { InvitationEmailsStrategy } from "./data-lifecycle-service";

const strategy = () => new InvitationEmailsStrategy({ entityType: "invitation_emails", cronSchedule: "*/15 * * * *", enabled: true });
beforeEach(() => jest.resetAllMocks());

it("runs both, and one failing does not stop the other or repeat the database error", async () => {
  mockReminders.mockRejectedValue(new Error("Failed query ... params: inviteReminder:secret-id"));
  mockJoined.mockResolvedValue({ sent: 1 });
  const result = await strategy().execute();
  expect(result).toMatchObject({ success: false, details: { joined: { sent: 1 } } });
  expect(result.errors).toEqual(["Invitation emails (reminders) failed: Error"]);
});

it("sends nothing on a dry run", async () => {
  expect(await strategy().execute(true)).toMatchObject({ success: true });
  expect(mockReminders).not.toHaveBeenCalled();
  expect(mockJoined).not.toHaveBeenCalled();
});
