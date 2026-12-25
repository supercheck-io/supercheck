import { z } from "zod";

// Define the schema for notification channels
export const notificationChannelSchema = z.object({
  createdByName: z.string().nullable().optional(),
  createdByImage: z.string().nullable().optional(),
  id: z.string(),
  name: z.string(),
  type: z.enum(["email", "slack", "webhook", "telegram", "discord", "teams"]),
  config: z.record(z.string(), z.unknown()),
  isEnabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
  lastUsed: z.string().optional(),
  health: z.object({ state: z.enum(["ok", "auth_failed", "failing", "unknown"]), at: z.string().nullable() }).optional(),
  lastTest: z.object({ state: z.enum(["ok", "auth_failed", "failing", "unknown"]), at: z.string().nullable() }).nullable().optional(),
  usage: z.object({ monitors: z.number(), jobs: z.number(), policy: z.boolean(), onCall: z.boolean().optional() }).optional(),
});

export type NotificationChannel = z.infer<typeof notificationChannelSchema>; 