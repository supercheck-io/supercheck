import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";

import {
  monitorNotificationSettings,
  notificationProviders,
  sreServiceResources,
  sreServices,
  statusPageComponentMonitors,
  statusPageComponents,
  statusPages,
} from "@/db/schema";
import { decryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
import { db } from "@/utils/db";

type Named = { id: string; name: string };
/** Null: the person may not see this part. */
export type MonitorWhenItFails = {
  channels: Array<Named & { isEnabled: boolean; configUnavailable: boolean }> | null;
  services: Named[] | null;
  statusPages: Named[] | null;
};
type Scope = { organizationId: string; projectId: string };

/** The linked channels, as the worker reads them: a link can be added without changing the monitor's alert settings. */
async function linkedChannels(scope: Scope, monitorId: string) {
  const rows = await db
    .select({ id: notificationProviders.id, name: notificationProviders.name, isEnabled: notificationProviders.isEnabled, config: notificationProviders.config })
    .from(monitorNotificationSettings)
    .innerJoin(notificationProviders, eq(notificationProviders.id, monitorNotificationSettings.notificationProviderId))
    .where(and(eq(monitorNotificationSettings.monitorId, monitorId), eq(notificationProviders.organizationId, scope.organizationId), eq(notificationProviders.projectId, scope.projectId)))
    .orderBy(asc(notificationProviders.name), asc(notificationProviders.id));
  return rows.map(({ config, isEnabled, ...channel }) => {
    let configUnavailable = false;
    try {
      decryptNotificationProviderConfig(config, scope.projectId);
    } catch {
      configUnavailable = true;
    }
    return { ...channel, isEnabled: Boolean(isEnabled), configUnavailable };
  });
}

// The link table has no tenant columns, so the scope is on the service.
const serviceOfMonitor = (scope: Scope, monitorId: string) => and(
  eq(sreServiceResources.resourceType, "monitor"),
  eq(sreServiceResources.resourceId, monitorId),
  eq(sreServices.organizationId, scope.organizationId),
  eq(sreServices.projectId, scope.projectId),
  eq(sreServices.status, "active"),
);

/** In the order of findServiceForSource: the first is the one the monitor's incidents go to. */
const linkedServices = (scope: Scope, monitorId: string) =>
  db.select({ id: sreServices.id, name: sreServices.name }).from(sreServiceResources)
    .innerJoin(sreServices, eq(sreServices.id, sreServiceResources.serviceId))
    .where(serviceOfMonitor(scope, monitorId))
    .orderBy(sql`case ${sreServiceResources.relationship} when 'monitors' then 0 when 'owned' then 1 else 2 end`, asc(sreServiceResources.createdAt), asc(sreServiceResources.id));

/** Published pages with a visible component that has the monitor, or a service the monitor belongs to. */
const showingPages = (scope: Scope, monitorId: string) => {
  const services = db.select({ id: sreServices.id }).from(sreServiceResources)
    .innerJoin(sreServices, eq(sreServices.id, sreServiceResources.serviceId))
    .where(serviceOfMonitor(scope, monitorId));
  const pages = db.select({ id: statusPageComponents.statusPageId }).from(statusPageComponents)
    .leftJoin(statusPageComponentMonitors, and(eq(statusPageComponentMonitors.componentId, statusPageComponents.id), eq(statusPageComponentMonitors.monitorId, monitorId)))
    .where(and(eq(statusPageComponents.showcase, true), or(isNotNull(statusPageComponentMonitors.monitorId), inArray(statusPageComponents.serviceId, services))));
  return db.select({ id: statusPages.id, name: statusPages.name }).from(statusPages)
    .where(and(eq(statusPages.organizationId, scope.organizationId), eq(statusPages.projectId, scope.projectId), eq(statusPages.status, "published"), inArray(statusPages.id, pages)))
    .orderBy(asc(statusPages.name), asc(statusPages.id));
};

/** Who a failure of this monitor is sent to and where the monitor is used. The caller must have proved that the monitor is in the scope. */
export async function loadMonitorWhenItFails(scope: Scope, monitorId: string, may: { channels: boolean; services: boolean; statusPages: boolean }): Promise<MonitorWhenItFails> {
  const [channels, services, pages] = await Promise.all([
    may.channels ? linkedChannels(scope, monitorId) : null,
    may.services ? linkedServices(scope, monitorId) : null,
    may.statusPages ? showingPages(scope, monitorId) : null,
  ]);
  return { channels, services, statusPages: pages };
}
