import { isUuid } from "@/lib/uuid";

import NotificationMonitorDetailsPage from "../../../notification-monitor/[id]/page";
import { requireSignIn } from "../../../require-sign-in";

/** The monitor page at an address the mobile app does not open itself, so "Open full report" in the app stays in the browser. */
export default async function ReportMonitorPage(props: Parameters<typeof NotificationMonitorDetailsPage>[0]) {
  const { report } = await props.searchParams;
  await requireSignIn(`/report/monitor/${(await props.params).id}${typeof report === "string" && isUuid(report) ? `?report=${report}` : ""}`);
  return NotificationMonitorDetailsPage(props);
}
