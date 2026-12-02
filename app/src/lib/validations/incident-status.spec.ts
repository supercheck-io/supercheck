import { updateIncidentStatusSchema } from "./incident-status";
import { createIncidentSchema } from "@/lib/status-page-incident-core";

const id = "018f0000-0000-7000-8000-000000000001";

// SC-439: a caller that does not ask for subscriber emails must not send them.
it("status update does not notify subscribers unless asked", () => {
  const parsed = updateIncidentStatusSchema.parse({ incidentId: id, statusPageId: id, status: "investigating", body: "Looking" });
  expect(parsed.deliverNotifications).toBe(false);
  expect(updateIncidentStatusSchema.parse({ incidentId: id, statusPageId: id, status: "investigating", body: "Looking", deliverNotifications: true }).deliverNotifications).toBe(true);
});

it("new status page incident does not notify subscribers unless asked", () => {
  const shape = createIncidentSchema.shape.deliverNotifications;
  expect(shape.parse(undefined)).toBe(false);
  expect(shape.parse(true)).toBe(true);
});

// SC-448: left out, the stored start and end notice choice must stay as it is.
it("status update leaves the maintenance notice choice unset unless given", () => {
  const input = { incidentId: id, statusPageId: id, status: "investigating", body: "Looking" } as const;
  expect(updateIncidentStatusSchema.parse(input).maintenanceNotifications).toBeUndefined();
  expect(updateIncidentStatusSchema.parse({ ...input, maintenanceNotifications: false }).maintenanceNotifications).toBe(false);
});
