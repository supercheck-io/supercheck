import { z } from "zod";

// Define the schema for alert history
export const alertHistorySchema = z.object({
  id: z.string(),
  targetType: z.enum(["monitor", "job"]),
  targetId: z.string(),
  targetName: z.string(),
  /** The monitor or job was deleted; the alert is kept under the name it had. */
  targetDeleted: z.boolean().optional(),
  type: z.string(),
  message: z.string(),
  status: z.enum(["sent", "failed", "pending"]),
  timestamp: z.string(),
  notificationProvider: z.string(),
  /** The incident this alert belonged to, if any. */
  incident: z.object({ id: z.string(), number: z.number() }).nullable().optional(),
  metadata: z
    .object({
      errorMessage: z.string().nullable().optional(),
      provider: z.record(z.string(), z.unknown()).optional(),
      correlation: z.record(z.string(), z.unknown()).optional(),
      delivery: z.record(z.string(), z.unknown()).optional(),
    })
    .catchall(z.unknown())
    .optional(),
});

export type AlertHistory = z.infer<typeof alertHistorySchema>;
