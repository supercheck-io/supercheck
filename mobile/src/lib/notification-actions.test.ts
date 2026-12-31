import * as Notifications from "expo-notifications";

import { api, ApiError, ConnectionError } from "@/lib/api";
import { acknowledgeFromNotification, pushTarget } from "@/lib/notification-actions";
import { queryClient } from "@/lib/query-client";
import { endSession, startSession } from "@/lib/session";

jest.mock("expo-notifications", () => ({
  addNotificationResponseReceivedListener: jest.fn(),
  dismissNotificationAsync: jest.fn(async () => undefined),
  scheduleNotificationAsync: jest.fn(async () => "id"),
}));
jest.mock("@/lib/api", () => ({ ...jest.requireActual("@/lib/api"), api: jest.fn() }));

const apiMock = api as unknown as jest.Mock;
const notify = Notifications.scheduleNotificationAsync as jest.Mock;
const incident = { kind: "incident", targetId: "01a2a383-f0ce-700f-8613-2b5f93b01e43", projectId: "01a2a383-ee58-7462-baed-17c5a9c2731b" };
const tap = (identifier: string, data: Record<string, unknown> = incident, actionIdentifier = "acknowledge", date = 1) =>
  acknowledgeFromNotification({ actionIdentifier, notification: { date, request: { identifier, content: { data } } } } as never);

beforeEach(() => {
  jest.clearAllMocks();
  apiMock.mockResolvedValue({});
  startSession({ cookie: { name: "a", value: "b" }, deviceId: "d" });
});

it("acknowledges in the incident's own project, once per notification", async () => {
  await tap("one");
  await tap("one");
  expect(apiMock).toHaveBeenCalledTimes(1);
  expect(apiMock).toHaveBeenCalledWith(`/api/sre/incidents/${incident.targetId}/acknowledge`, { method: "POST", projectId: incident.projectId });
  expect(Notifications.dismissNotificationAsync).toHaveBeenCalledWith("one");
  expect(notify).not.toHaveBeenCalled();
});

it("answers only for the outage the notification was about", async () => {
  const runId = "01a2a384-0000-7000-8000-000000000001";
  await tap("run", { ...incident, runId });
  expect(apiMock).toHaveBeenLastCalledWith(`/api/sre/incidents/${incident.targetId}/acknowledge?runId=${runId}`, { method: "POST", projectId: incident.projectId });
  await tap("bad run", { ...incident, runId: "../x" });
  expect(apiMock).toHaveBeenLastCalledWith(`/api/sre/incidents/${incident.targetId}/acknowledge`, { method: "POST", projectId: incident.projectId });
});

it("names the opening of an alert that has no page run, and says so when it opened again", async () => {
  const opening = "2026-01-02T10:00:00.654Z";
  const refresh = jest.spyOn(queryClient, "invalidateQueries");
  apiMock.mockRejectedValueOnce(new ApiError("This incident opened again. Refresh to see it", 409));
  await tap("opening", { ...incident, opening });
  expect(apiMock).toHaveBeenLastCalledWith(`/api/sre/incidents/${incident.targetId}/acknowledge?opening=${encodeURIComponent(opening)}`, { method: "POST", projectId: incident.projectId });
  expect(notify.mock.calls[0][0].content.body).toBe("This incident opened again. Refresh to see it. Open the incident and try again.");
  expect(refresh).toHaveBeenCalledTimes(1);
  await tap("bad opening", { ...incident, opening: "2026&x=1" });
  expect(apiMock).toHaveBeenLastCalledWith(`/api/sre/incidents/${incident.targetId}/acknowledge`, { method: "POST", projectId: incident.projectId });
});

it("acknowledges again when the incident came back under the same identifier", async () => {
  await tap("again", incident, "acknowledge", 1);
  await tap("again", incident, "acknowledge", 2);
  expect(apiMock).toHaveBeenCalledTimes(2);
});

it("says so when nothing was acknowledged or no answer came, and can be tried again", async () => {
  const refresh = jest.spyOn(queryClient, "invalidateQueries");
  refresh.mockClear();
  apiMock.mockRejectedValueOnce(new ConnectionError());
  await tap("two");
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ content: expect.objectContaining({ title: "May not be acknowledged", body: "We could not confirm that this went through. Open the incident to check.", data: incident }) }));
  await tap("two");
  expect(apiMock).toHaveBeenCalledTimes(2);

  apiMock.mockRejectedValueOnce(new ApiError("This incident is already resolved.", 409));
  await tap("three");
  expect(notify.mock.calls[1][0].content).toMatchObject({ title: "Not acknowledged", body: expect.stringContaining("already resolved") });

  await endSession();
  await tap("four");
  expect(apiMock).toHaveBeenCalledTimes(3);
  expect(notify.mock.calls[2][0].content.body).toContain("Sign in to Supercheck again.");
});

it("does nothing for a plain tap or another kind of alert", async () => {
  await tap("five", incident, "open");
  await tap("six", { ...incident, kind: "monitor" });
  await tap("seven", { kind: "test" });
  expect(apiMock).not.toHaveBeenCalled();
});

it("only accepts ids that are ids", () => {
  expect(pushTarget(incident)).toEqual(incident);
  expect(pushTarget({ ...incident, targetId: "../../me/account" })).toBeNull();
  expect(pushTarget({ ...incident, projectId: undefined })).toBeNull();
  expect(pushTarget({ kind: "test" })).toBeNull();
  expect(pushTarget(undefined)).toBeNull();
});

it("asks again when the answer to \"Still working on this?\" may not be saved", async () => {
  apiMock.mockRejectedValueOnce(new ConnectionError());
  await acknowledgeFromNotification({ actionIdentifier: "acknowledge", notification: { date: 1, request: { identifier: "asked", content: { data: incident, categoryIdentifier: "still_working" } } } } as never);
  expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ content: expect.objectContaining({ title: "Your answer may not be saved", categoryIdentifier: "still_working" }) }));
});
