import { useNotificationProviders } from "@/hooks/use-alerts";
import { useProjectContext } from "@/hooks/use-project-context";
import { canConfigureOnCall, canCreateNotifications } from "@/lib/rbac/client-permissions";
import { normalizeRole } from "@/lib/rbac/role-normalizer";
import { useSession } from "@/utils/auth-client";

/** What a new monitor or job needs to know about the channels of the project, before anyone opens its alert step. */
export function useNewAlertChannels() {
  const { providers, isLoading, error, invalidate } = useNotificationProviders();
  const { currentProject } = useProjectContext();
  const session = useSession();
  const role = normalizeRole(currentProject?.userRole);
  const mayAddChannel = canCreateNotifications(role);
  const needsEmail = !error && !providers.length && mayAddChannel;
  const state: "ready" | "loading" | "failed" = isLoading || (needsEmail && session.isPending) ? "loading" : error ? "failed" : "ready";
  return {
    providers,
    state,
    /** The channels that a new monitor or job tells. */
    working: providers.filter((channel) => channel.isEnabled && !channel.configUnavailable).map(({ id }) => id),
    mayAddChannel,
    mayConfigureOnCall: canConfigureOnCall(role),
    /** The person's own address, which becomes the first channel of the project. */
    firstEmail: state === "ready" && needsEmail ? session.data?.user?.email : undefined,
    refresh: invalidate,
  };
}
