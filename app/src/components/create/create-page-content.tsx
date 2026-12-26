"use client";

import React, { useState, useCallback } from "react";
import { CreateCard } from "./create-card";
import { useRouter } from "next/navigation";
import { CalendarClock, Video, Chrome } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { monitorTypes } from "@/components/monitors/data";
import { types } from "@/components/tests/data";
import { K6Logo } from "@/components/logo/k6-logo";
import { PlaywrightLogo } from "@/components/logo/playwright-logo";
import { AREA_TEXT, NAV } from "@/lib/nav-areas";
import { ADMIN_TYPES, VARIABLE_TYPES, typeText } from "@/lib/type-tones";
import { notificationProviders } from "@/components/alerts/data";

type ScriptType =
  | "browser"
  | "api"
  | "custom"
  | "database"
  | "agent"
  | "performance"
  | "record";

export type QuickCreateCapabilities = {
  canDeclareIncidents: boolean;
  canScheduleMaintenance: boolean;
  canCreateProjects: boolean;
  canInviteMembers: boolean;
  canCreateCliTokens: boolean;
  canInvestigateSre: boolean;
  canCreateSreServices: boolean;
  canConfigureSreConnectors: boolean;
  canCreateTests: boolean;
  canCreateJobs: boolean;
  canCreateMonitors: boolean;
  canCreateStatusPages: boolean;
  canCreateVariables: boolean;
  canCreateNotifications: boolean;
};

// Extension URLs
const CHROME_WEB_STORE_URL =
  "https://chromewebstore.google.com/detail/supercheck-recorder/gfmbcelfhhfmifdkccnbgdadibdfhioe";
const EDGE_ADDONS_URL =
  "https://microsoftedge.microsoft.com/addons/detail/supercheck-recorder/ngmlkgfgmdnfpddohcbfdgihennolnem";

// Detect browser type
function detectBrowser(): "chrome" | "edge" | "unsupported" {
  if (typeof navigator === "undefined") return "unsupported";

  const userAgent = navigator.userAgent.toLowerCase();

  // Edge uses "edg" in user agent
  if (userAgent.includes("edg")) return "edge";

  // Chrome - must check after Edge since Edge also contains Chrome
  // Most Chromium browsers (Brave, Vivaldi, etc.) include "Chrome" in UA
  if (userAgent.includes("chrome") && !userAgent.includes("edg"))
    return "chrome";

  // All other browsers (Safari, Firefox, etc.) are unsupported
  return "unsupported";
}

export function CreatePageContent({
  capabilities,
}: {
  capabilities: QuickCreateCapabilities;
}) {
  const router = useRouter();
  const [showUnsupportedDialog, setShowUnsupportedDialog] = useState(false);
  const cardGridClass =
    "grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3";

  const testTypes = [
    ...types.map((type) => ({
      icon: <type.icon size={20} className={type.color} />,
      title: type.label,
      description:
        type.value === "browser"
          ? "Automate browser flows"
          : type.value === "api"
            ? "Validate API behavior"
            : type.value === "database"
              ? "Check database queries"
              : type.value === "custom"
                ? "Script a custom check"
                : type.value === "agent"
                  ? "Test your AI agent"
                  : "Run performance tests",
      path: `/playground?scriptType=${type.value}`,
      scriptType: type.value as ScriptType,
    })),
    {
      icon: <Video size={20} className="text-automate" />,
      title: "Record",
      description: "Capture a browser flow",
      path: "", // Handled by custom onClick
      scriptType: "record" as ScriptType,
    },
  ];

  const handleRecordClick = useCallback(() => {
    const browser = detectBrowser();

    if (browser === "unsupported") {
      setShowUnsupportedDialog(true);
      return;
    }

    const url = browser === "edge" ? EDGE_ADDONS_URL : CHROME_WEB_STORE_URL;
    window.open(url, "_blank");
  }, []);

  const jobTypes = [
    {
      icon: <PlaywrightLogo width={20} height={20} />,
      title: "Playwright Job",
      description: "Schedule browser suites",
      onClick: () => router.push("/jobs/create/playwright"),
    },
    {
      icon: <K6Logo width={20} height={20} />,
      title: "k6 Performance Job",
      description: "Schedule load checks",
      onClick: () => router.push("/jobs/create/k6"),
    },
  ];

  const variableTypes = (["variable", "secret", "file"] as const).map((key) => {
    const { icon: Icon, label } = VARIABLE_TYPES[key];
    return {
      icon: <Icon size={20} className={typeText("variable", key)} />,
      title: label,
      description: {
        variable: "Store plain config",
        secret: "Store encrypted values",
        file: "Upload project files",
      }[key],
      onClick: () =>
        router.push(
          key === "variable"
            ? "/variables?create=true"
            : `/variables?create=true&type=${key}`,
        ),
    };
  });

  const statusPageTypes = [
    {
      icon: (
        <NAV.statusPages.icon
          size={20}
          className={AREA_TEXT[NAV.statusPages.tone]}
        />
      ),
      title: "Status Page",
      description: "Publish service health",
      onClick: () => router.push("/status-pages?create=true"),
    },
  ];

  const notificationDescriptions: Record<string, string> = {
    email: "Send alert emails",
    slack: "Post alerts to Slack",
    webhook: "Call an HTTP endpoint",
    telegram: "Send Telegram alerts",
    discord: "Post alerts to Discord",
    teams: "Post alerts to Teams",
  };

  const notificationTypes = notificationProviders.map((provider) => {
    const IconComponent = provider.icon;
    return {
      icon: <IconComponent size={20} className={provider.color} />,
      title: provider.label,
      description: notificationDescriptions[provider.type] ?? "Send alerts",
      onClick: () =>
        router.push(`/notifications?create=true&type=${provider.type}`),
    };
  });
  const respondTypes = [
    capabilities.canDeclareIncidents
      ? {
          icon: (
            <NAV.incidents.icon
              size={20}
              className={AREA_TEXT[NAV.incidents.tone]}
            />
          ),
          title: "Declare incident",
          description: "Open an incident by hand",
          onClick: () => router.push("/incidents?new=1"),
        }
      : null,
    capabilities.canScheduleMaintenance
      ? {
          icon: (
            <CalendarClock size={20} className={AREA_TEXT[NAV.incidents.tone]} />
          ),
          title: "Schedule maintenance",
          description: "Mute alerts for planned work",
          onClick: () => router.push("/monitors?tab=maintenance&new=1"),
        }
      : null,
  ].filter((item): item is NonNullable<typeof item> => Boolean(item));

  const investigationTypes = capabilities.canInvestigateSre
    ? [
        {
          icon: (
            <NAV.copilot.icon
              size={20}
              className={AREA_TEXT[NAV.copilot.tone]}
            />
          ),
          title: "Copilot",
          description: "Start read-only triage",
          onClick: () => router.push("/copilot"),
        },
        {
          icon: (
            <NAV.incidents.icon
              size={20}
              className={AREA_TEXT[NAV.incidents.tone]}
            />
          ),
          title: "Incidents",
          description: "Review response queue",
          onClick: () => router.push("/incidents"),
        },
      ]
    : [];
  const sreSetupTypes = [
    capabilities.canCreateSreServices
      ? {
          icon: (
            <NAV.services.icon
              size={20}
              className={AREA_TEXT[NAV.services.tone]}
            />
          ),
          title: "Service",
          description: "Define service topology",
          onClick: () => router.push("/services?create=true"),
        }
      : null,
    capabilities.canConfigureSreConnectors
      ? {
          icon: (
            <NAV.integrations.icon
              size={20}
              className={AREA_TEXT[NAV.integrations.tone]}
            />
          ),
          title: "Integration",
          description: "Connect evidence sources",
          onClick: () => router.push("/org-admin?tab=integrations"),
        }
      : null,
    capabilities.canConfigureSreConnectors
      ? {
          icon: (
            <NAV.privateAgents.icon
              size={20}
              className={AREA_TEXT[NAV.privateAgents.tone]}
            />
          ),
          title: "Private Agent",
          description: "Register private access",
          onClick: () => router.push("/org-admin?tab=private-agents"),
        }
      : null,
  ].filter((item): item is NonNullable<typeof item> => Boolean(item));
  const adminSetupTypes = [
    capabilities.canCreateProjects
      ? {
          icon: (
            <ADMIN_TYPES.project.icon
              size={20}
              className={typeText("admin", "project")}
            />
          ),
          title: "Project",
          description: "Manage workspaces",
          onClick: () => router.push("/org-admin?tab=projects"),
        }
      : null,
    capabilities.canInviteMembers
      ? {
          icon: (
            <ADMIN_TYPES.member.icon
              size={20}
              className={typeText("admin", "member")}
            />
          ),
          title: "Member",
          description: "Invite users",
          onClick: () => router.push("/org-admin?tab=members"),
        }
      : null,
    capabilities.canCreateCliTokens
      ? {
          icon: (
            <ADMIN_TYPES.cliToken.icon
              size={20}
              className={typeText("admin", "cliToken")}
            />
          ),
          title: "CLI Token",
          description: "Create CLI access",
          onClick: () => router.push("/org-admin?tab=cli-tokens"),
        }
      : null,
  ].filter((item): item is NonNullable<typeof item> => Boolean(item));

  return (
    <div className="mx-auto mt-3 p-4">
      {Object.values(capabilities).every((allowed) => !allowed) && (
        <p className="text-muted-foreground text-sm">
          You have view access in this project, so there is nothing to create here. Ask a project admin for editor access.
        </p>
      )}
      {respondTypes.length > 0 && (
        <>
          <div className="mb-3 pl-1">
            <h2 className="text-md font-semibold">Respond to an incident</h2>
            <p className="text-muted-foreground mt-0.5 text-sm">
              Declare an incident for a problem no alert caught
            </p>
          </div>
          <div className={`${cardGridClass} mb-6`}>
            {respondTypes.map((respondType) => (
              <CreateCard
                key={respondType.title}
                icon={respondType.icon}
                title={respondType.title}
                description={respondType.description}
                onClick={respondType.onClick}
              />
            ))}
          </div>
        </>
      )}
      {capabilities.canCreateTests && (
        <>
          <div className="mb-3 pl-1">
            <h2 className="text-md font-semibold">Create New Test</h2>
            <p className="text-muted-foreground text-sm mt-0.5">
              Select the type of test you want to create
            </p>
          </div>

          <div className={cardGridClass}>
            {testTypes.map((testType) => (
              <CreateCard
                key={testType.scriptType || testType.title}
                icon={testType.icon}
                title={testType.title}
                description={testType.description}
                onClick={() =>
                  testType.title === "Record"
                    ? handleRecordClick()
                    : router.push(testType.path)
                }
                className={testType.title === "Record" ? "border-dashed" : ""}
              />
            ))}
          </div>
        </>
      )}

      {/* Unsupported Browser Dialog */}
      <Dialog
        open={showUnsupportedDialog}
        onOpenChange={setShowUnsupportedDialog}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-3">
              <div className="flex items-center justify-center w-8 h-8 rounded-full bg-warning/10">
                <Chrome className="h-4 w-4 text-warning" />
              </div>
              <span>Browser Not Supported</span>
            </DialogTitle>
            <DialogDescription>
              The Supercheck Recorder extension requires a Chromium-based
              browser
            </DialogDescription>
          </DialogHeader>

          <div className="py-4 space-y-4">
            <div className="rounded-lg border bg-muted/50 p-4 space-y-3">
              <p className="text-sm font-medium">Supported Browsers:</p>
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-2">
                  <Chrome className="h-5 w-5 text-type-sky" />
                  <span className="text-sm">Google Chrome</span>
                </div>
                <div className="flex items-center gap-2">
                  <Chrome className="h-5 w-5 text-type-blue" />
                  <span className="text-sm">Microsoft Edge</span>
                </div>
              </div>
              <p className="text-xs text-muted-foreground mt-2">
                Also compatible with Brave, Opera, Vivaldi, and other
                Chromium-based browsers.
              </p>
            </div>

            <p className="text-sm text-muted-foreground">
              Please open Supercheck in a Chromium-based browser to use the
              browser recording feature.
            </p>
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setShowUnsupportedDialog(false)}
              className="w-full"
            >
              Got it
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {capabilities.canCreateJobs && (
        <>
          <div className="mt-6 mb-3 pl-1">
            <h2 className="text-md font-semibold">Create New Job</h2>
            <p className="text-muted-foreground text-sm mt-0.5">
              Configure a new automated or manual job
            </p>
          </div>

          <div className={cardGridClass}>
            {jobTypes.map((jobType) => (
              <CreateCard
                key={jobType.title}
                icon={jobType.icon}
                title={jobType.title}
                description={jobType.description}
                onClick={jobType.onClick}
              />
            ))}
          </div>
        </>
      )}

      {investigationTypes.length > 0 && (
        <>
          <div className="mt-6 mb-3 pl-1">
            <h2 className="text-md font-semibold">Investigate with AI SRE</h2>
            <p className="text-muted-foreground mt-0.5 text-sm">
              Open read-only triage, evidence graph, and investigation tools
            </p>
          </div>

          <div className={cardGridClass}>
            {investigationTypes.map((investigationType) => (
              <CreateCard
                key={investigationType.title}
                icon={investigationType.icon}
                title={investigationType.title}
                description={investigationType.description}
                onClick={investigationType.onClick}
              />
            ))}
          </div>
        </>
      )}

      {sreSetupTypes.length > 0 && (
        <>
          <div className="mt-6 mb-3 pl-1">
            <h2 className="text-md font-semibold">Configure AI SRE</h2>
            <p className="text-muted-foreground mt-0.5 text-sm">
              Add services, read-only connectors, recipes, and Private Agents
            </p>
          </div>

          <div className={cardGridClass}>
            {sreSetupTypes.map((setupType) => (
              <CreateCard
                key={setupType.title}
                icon={setupType.icon}
                title={setupType.title}
                description={setupType.description}
                onClick={setupType.onClick}
              />
            ))}
          </div>
        </>
      )}

      {adminSetupTypes.length > 0 && (
        <>
          <div className="mt-6 mb-3 pl-1">
            <h2 className="text-md font-semibold">Admin Setup</h2>
            <p className="text-muted-foreground mt-0.5 text-sm">
              Manage project, member, and CLI access
            </p>
          </div>

          <div className={`${cardGridClass} mb-2`}>
            {adminSetupTypes.map((setupType) => (
              <CreateCard
                key={setupType.title}
                icon={setupType.icon}
                title={setupType.title}
                description={setupType.description}
                onClick={setupType.onClick}
              />
            ))}
          </div>
        </>
      )}

      {capabilities.canCreateMonitors && (
        <>
          <div className="mt-6 mb-3 pl-1">
            <h2 className="text-md font-semibold">Create New Monitor</h2>
            <p className="text-muted-foreground text-sm mt-0.5">
              Select the type of uptime monitor you want to create
            </p>
          </div>

          <div className={cardGridClass}>
            {monitorTypes.map((monitorType) => {
              const IconComponent = monitorType.icon;
              return (
                <CreateCard
                  key={monitorType.value}
                  icon={
                    <IconComponent size={20} className={monitorType.color} />
                  }
                  title={monitorType.label}
                  description={
                    monitorType.value === "http_request"
                      ? "Check HTTP endpoints"
                      : monitorType.value === "website"
                        ? "Monitor website health"
                        : monitorType.value === "ping_host"
                          ? "Ping a host"
                          : monitorType.value === "port_check"
                            ? "Check a network port"
                            : monitorType.value === "mcp_server"
                              ? "Check an MCP server"
                              : monitorType.value === "heartbeat"
                                ? "Alert when a job stops pinging"
                                : "Run scheduled flows"
                  }
                  onClick={() =>
                    router.push(`/monitors/create?type=${monitorType.value}`)
                  }
                />
              );
            })}
          </div>
        </>
      )}

      {capabilities.canCreateStatusPages && (
        <>
          <div className="mt-6 mb-3 pl-1">
            <h2 className="text-md font-semibold">Create Status Page</h2>
            <p className="text-muted-foreground text-sm mt-0.5">
              Create and manage public status pages for your services
            </p>
          </div>

          <div className={cardGridClass}>
            {statusPageTypes.map((statusPageType) => (
              <CreateCard
                key={statusPageType.title}
                icon={statusPageType.icon}
                title={statusPageType.title}
                description={statusPageType.description}
                onClick={statusPageType.onClick}
              />
            ))}
          </div>
        </>
      )}

      {capabilities.canCreateVariables && (
        <>
          <div className="mt-6 mb-3 pl-1">
            <h2 className="text-md font-semibold">Create Variable</h2>
            <p className="text-muted-foreground text-sm mt-0.5">
              Create a variable, secret, or file for your project
            </p>
          </div>

          <div className={cardGridClass}>
            {variableTypes.map((variableType) => (
              <CreateCard
                key={variableType.title}
                icon={variableType.icon}
                title={variableType.title}
                description={variableType.description}
                onClick={variableType.onClick}
              />
            ))}
          </div>
        </>
      )}

      {capabilities.canCreateNotifications && (
        <>
          <div className="mt-6 mb-3 pl-1">
            <h2 className="text-md font-semibold">
              Create Notification Provider
            </h2>
            <p className="text-muted-foreground text-sm mt-0.5">
              Configure alert notifications and view delivery history
            </p>
          </div>

          <div className={`${cardGridClass} mb-2`}>
            {notificationTypes.map((notificationType) => (
              <CreateCard
                key={notificationType.title}
                icon={notificationType.icon}
                title={notificationType.title}
                description={notificationType.description}
                onClick={notificationType.onClick}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
