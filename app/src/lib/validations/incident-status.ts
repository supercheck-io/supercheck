import { z } from "zod";

/** Server limits shared by the REST/CLI/MCP schemas and the dashboard incident dialogs. */
export const INCIDENT_TITLE_MAX_LENGTH = 255;
export const INCIDENT_MESSAGE_MAX_LENGTH = 10000;

export const updateIncidentStatusSchema = z
  .object({
    incidentId: z.string().guid(),
    statusPageId: z.string().guid(),
    status: z.enum([
      "investigating",
      "identified",
      "monitoring",
      "resolved",
      "scheduled",
    ]),
    body: z
      .string()
      .min(1, "Update message is required")
      .max(INCIDENT_MESSAGE_MAX_LENGTH, "Update message too long"),
    deliverNotifications: z.boolean().default(false),
    restoreComponentStatus: z.boolean().default(false), // If true and status is resolved, restore components to operational
    // Scheduled or in-progress maintenance only: whether its automatic start and end notices notify subscribers.
    // No default: callers that leave it out (SRE fan-out, component delete) must not change the stored choice.
    maintenanceNotifications: z.boolean().optional(),
    scheduledFor: z.coerce.date().optional(),
    scheduledUntil: z.coerce.date().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.status !== "scheduled") return;
    if (!data.scheduledFor)
      ctx.addIssue({
        code: "custom",
        path: ["scheduledFor"],
        message: "Start time is required for scheduled maintenance",
      });
    if (!data.scheduledUntil)
      ctx.addIssue({
        code: "custom",
        path: ["scheduledUntil"],
        message: "End time is required for scheduled maintenance",
      });
    if (
      data.scheduledFor &&
      data.scheduledUntil &&
      data.scheduledFor >= data.scheduledUntil
    )
      ctx.addIssue({
        code: "custom",
        path: ["scheduledUntil"],
        message: "End time must be after the start time",
      });
    if (data.scheduledUntil && data.scheduledUntil <= new Date())
      ctx.addIssue({
        code: "custom",
        path: ["scheduledUntil"],
        message: "End time must be in the future",
      });
  });

export type UpdateIncidentStatusData = z.infer<
  typeof updateIncidentStatusSchema
>;

