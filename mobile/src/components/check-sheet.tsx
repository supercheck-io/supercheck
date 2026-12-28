import { View } from "react-native";

import { ExternalLink } from "@/components/icons";
import { Picture } from "@/components/picture";
import { Sheet } from "@/components/sheet";
import { useToast } from "@/components/toast";
import { Button, Facts, Txt } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { milliseconds, moment, place } from "@/lib/format";
import { useMonitorCheck } from "@/lib/queries";
import { useColors } from "@/lib/theme";
import type { MonitorResult, MonitorType } from "@/lib/types";
import { openWebPage } from "@/lib/web-page";

/** One check. What the list already knows shows at once; the screenshot and report of a browser check follow. */
export function CheckSheet({ monitorId, type, result, onClose }: { monitorId: string; type: MonitorType; result: MonitorResult; onClose: () => void }) {
  const toast = useToast();
  const colors = useColors();
  const query = useMonitorCheck(monitorId, result.id);
  const check = query.data;
  const browser = type === "synthetic_test";
  const title = check?.failure?.testTitle;
  const message = result.isUp ? null : (check?.failure?.message ?? result.details?.errorMessage ?? "The check failed without a message.");
  // An older server does not know this question: nothing is missing then that the screen promised.
  const failed = query.isError && !(query.error instanceof ApiError && query.error.status === 404);
  const reportPath = check?.reportPath;
  return (
    <Sheet title={result.isUp ? "Check passed" : "Check failed"} onClose={onClose}>
      {message ? (
        <View style={{ backgroundColor: colors.card, borderRadius: 14, padding: 14, gap: 4 }}>
          {title ? <Txt kind="strong">{title}</Txt> : null}
          <Txt kind="small" color={title ? "mutedText" : "text"} selectable>{message}</Txt>
        </View>
      ) : null}
      {check?.failure?.screenshotUrl ? <Picture path={check.failure.screenshotUrl} caption="Screenshot at the moment it failed" /> : null}
      <Facts
        rows={[
          ["Checked", moment(result.checkedAt)],
          ["From", type === "heartbeat" ? null : place(result.location)],
          [browser ? "Run duration" : "Response time", result.responseTimeMs == null ? null : milliseconds(result.responseTimeMs)],
          ["Status code", result.details?.statusCode ? String(result.details.statusCode) : null],
          ["Maintenance", result.inMaintenance ? "Yes, not counted in uptime" : null],
        ]}
      />
      {browser && query.isPending ? <Txt kind="small" color="mutedText">Loading the report</Txt> : null}
      {browser && failed ? <Button label="The report could not be loaded. Try again" busy={query.isFetching} onPress={() => void query.refetch()} /> : null}
      {check?.reportMissing ? <Txt kind="small" color="mutedText">The report could not be shown here. It may have been deleted.</Txt> : null}
      {reportPath ? <Button label="Open full report" icon={ExternalLink} onPress={() => void openWebPage(reportPath).catch(() => toast.failed(new Error("Could not open the report")))} /> : null}
      <Button label="Close" onPress={onClose} />
    </Sheet>
  );
}
