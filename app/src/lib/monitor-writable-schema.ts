import { z } from "zod";
import { monitorsUpdateSchema } from "@/db/schema";
import { WRITABLE_MONITOR_STATUS_VALUES } from "@/db/schema/types";

// Allowlist: createUpdateSchema accepts every column, including organizationId, projectId and scheduledJobId.
// Shared by PUT /api/monitors/[id] and the collection PUT so both reject the same bodies.
export const monitorWritableSchema = monitorsUpdateSchema
  .pick({
    name: true,
    description: true,
    type: true,
    target: true,
    frequencyMinutes: true,
    enabled: true,
    config: true,
  })
  // Name length is judged by monitorNameError (code points), not the column's UTF-16 limit.
  .extend({ name: z.string().optional(), status: z.enum(WRITABLE_MONITOR_STATUS_VALUES).optional() });
