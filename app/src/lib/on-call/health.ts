import { sql } from "drizzle-orm";

import { notInPendingOrganization } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";

import { incidentsToPage, openedAt } from "./still-needed";

const late = sql.raw("now() - interval '5 minutes'");

/** True when work the on-call timer should have done is minutes late: it runs every 15 seconds, and looks at each schedule at least hourly. */
export async function onCallIsBehind(): Promise<boolean> {
  const rows = await db.execute(sql`
    SELECT 1 FROM on_call_runs WHERE status = 'paging' AND next_step_at < ${late}
    UNION ALL SELECT 1 FROM on_call_deliveries WHERE status = 'pending' AND retry_at < ${late}
    UNION ALL SELECT 1 FROM on_call_schedules s JOIN organization o ON o.id = s.organization_id JOIN projects p ON p.id = s.project_id AND p.status <> 'deleted'
      WHERE s.next_check_at < ${late} AND o.on_call_enabled_at < ${late} AND ${notInPendingOrganization(sql`o.id`)}
    UNION ALL SELECT 1 ${incidentsToPage} AND ${openedAt} < ${late}
    LIMIT 1`);
  return rows.length > 0;
}
