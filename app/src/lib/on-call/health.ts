import { sql } from "drizzle-orm";

import { notInPendingOrganization } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";

import { expiredHold, incidentsToPage, openedAt, raisedWithin } from "./still-needed";

const late = sql.raw("now() - interval '5 minutes'");

/** True when work the on-call timer should have done is minutes late: it runs every 15 seconds, and looks at each schedule at least hourly. */
export async function onCallIsBehind(): Promise<boolean> {
  const rows = await db.execute(sql`
    SELECT 1 FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id
      WHERE r.status = 'paging' AND r.next_step_at < ${late} AND NOT ${expiredHold}
    UNION ALL SELECT 1 FROM on_call_deliveries d WHERE d.status = 'pending' AND d.retry_at < ${late}
      AND NOT EXISTS (SELECT 1 FROM on_call_runs r JOIN sre_incidents i ON i.id = r.incident_id WHERE r.id = d.run_id AND ${expiredHold})
    UNION ALL SELECT 1 FROM on_call_schedules s JOIN organization o ON o.id = s.organization_id
      WHERE s.next_check_at < ${late} AND ${notInPendingOrganization(sql`o.id`)}
    UNION ALL SELECT 1 ${incidentsToPage} AND ${openedAt} < ${late} AND NOT ${raisedWithin("5 minutes")}
    LIMIT 1`);
  return rows.length > 0;
}
