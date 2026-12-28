import { useRouter } from "expo-router";
import { Fragment } from "react";

import { BellRing, CircleCheck, CircleX, Globe, Siren } from "@/components/icons";
import { Screen } from "@/components/screen";
import { Empty, Heading, List, Row, Txt } from "@/components/ui";
import { clock, day } from "@/lib/format";
import { openProject, useAlerts, useProject } from "@/lib/queries";
import { useColors } from "@/lib/theme";
import type { Alert } from "@/lib/types";

/** A newer server may list a kind this version does not know: that one opens nothing. */
const SCREENS: Partial<Record<string, "/incident/[id]" | "/run/[id]" | "/monitor/[id]">> = { incident: "/incident/[id]", job: "/run/[id]", monitor: "/monitor/[id]" };

/** What happened in this person's projects, so an alert swiped away in a hurry is not lost. */
export default function AlertsScreen() {
  const colors = useColors();
  const router = useRouter();
  const alerts = useAlerts();
  const { projectId } = useProject();
  const days = new Map<string, Alert[]>();
  for (const alert of alerts.data?.alerts ?? []) days.set(day(alert.createdAt), [...(days.get(day(alert.createdAt)) ?? []), alert]);

  const open = (alert: Alert) => {
    const pathname = SCREENS[alert.kind];
    if (!pathname) return undefined;
    return () => {
      openProject(alert.projectId);
      router.push({ pathname, params: { id: alert.targetId } });
    };
  };
  const icon = (alert: Alert) => {
    if (alert.event === "resolved" || alert.event === "recovered") return <CircleCheck size={20} color={colors.success} />;
    if (alert.kind === "incident") return <Siren size={20} color={alert.severity === "sev1" || alert.severity === "sev2" ? colors.failure : colors.warning} />;
    if (alert.kind === "job") return <CircleX size={20} color={colors.failure} />;
    return SCREENS[alert.kind] ? <Globe size={20} color={colors.failure} /> : <BellRing size={20} color={colors.mutedText} />;
  };
  return (
    <Screen query={alerts}>
      {days.size ? (
        [...days].map(([name, items], position) => (
          <Fragment key={name}>
            <Heading first={position === 0}>{name}</Heading>
            <List>
              {items.map((alert, index) => (
                <Row
                  key={alert.id}
                  first={index === 0}
                  title={alert.title}
                  detail={[alert.body, `${clock(alert.createdAt)}${alert.projectId === projectId || `${alert.body}.`.includes(` in ${alert.projectName}.`) ? "" : `, ${alert.projectName}`}`].filter(Boolean).join("\n")}
                  lines={4}
                  left={icon(alert)}
                  onPress={open(alert)}
                />
              ))}
            </List>
          </Fragment>
        ))
      ) : (
        <Empty title="No alerts" text="Incidents and failures in your projects appear here." />
      )}
      {days.size ? <Txt kind="small" color="mutedText" style={{ marginTop: 18 }}>The last 7 days, up to 100 alerts.</Txt> : null}
    </Screen>
  );
}
