import NotificationRunPage from "../../../notification-run/[id]/page";
import { requireSignIn } from "../../../require-sign-in";

/** The run page at an address the mobile app does not open itself, so "Open full report" in the app stays in the browser. */
export default async function ReportRunPage(props: Parameters<typeof NotificationRunPage>[0]) {
  await requireSignIn(`/report/run/${(await props.params).id}`);
  return NotificationRunPage(props);
}
