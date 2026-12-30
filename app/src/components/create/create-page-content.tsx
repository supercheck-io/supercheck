"use client";

import React, { useState, useCallback } from "react";
import { CreateCard } from "./create-card";
import { useRouter } from "next/navigation";
import { Video, Chrome } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { CAPABILITY_FLAG, CREATE_GROUPS, createActionsFor, type CreateGroupId } from "@/lib/create-actions";
import type { ShellCapabilities } from "@/lib/create-capabilities";

export type QuickCreateCapabilities = ShellCapabilities;

const GROUP_HELP: Record<CreateGroupId, string> = {
  monitors: "Check that a site or service is up",
  tests: "Write a script and run it",
  jobs: "Run tests on a schedule",
  respond: "Declare what no alert caught, or plan ahead",
  statusPages: "Show people how your service is doing",
  notifications: "Choose where alerts go",
  setup: "Services, variables and connections",
  admin: "Projects, members and CLI access",
};

/** One line per card, by action id. */
const DESCRIPTIONS: Record<string, string> = {
  "monitor-website": "Monitor website health",
  "monitor-http_request": "Check HTTP endpoints",
  "monitor-ping_host": "Ping a host",
  "monitor-port_check": "Check a network port",
  "monitor-heartbeat": "Alert when a job stops pinging",
  "monitor-synthetic_test": "Run scheduled flows",
  "monitor-mcp_server": "Check an MCP server",
  "monitor-ai_endpoint": "Check an AI chat API",
  "test-browser": "Automate browser flows",
  "test-api": "Validate API behavior",
  "test-database": "Check database queries",
  "test-custom": "Script a custom check",
  "test-agent": "Test your AI agent",
  "test-performance": "Run performance tests",
  "job-playwright": "Schedule browser suites",
  "job-k6": "Schedule load checks",
  "respond-incident": "Open an incident by hand",
  "respond-maintenance": "Mute alerts for planned work",
  "respond-on-call": "Choose who is on call, and when",
  "status-page": "Publish service health",
  "notification-email": "Send alert emails",
  "notification-slack": "Post alerts to Slack",
  "notification-webhook": "Call an HTTP endpoint",
  "notification-telegram": "Send Telegram alerts",
  "notification-discord": "Post alerts to Discord",
  "notification-teams": "Post alerts to Teams",
  "sre-service": "Add a part of your product",
  "variable-variable": "Store plain config",
  "variable-secret": "Store encrypted values",
  "variable-file": "Upload project files",
  "sre-integration": "Connect GitHub, Grafana and more",
  "sre-private-agent": "Register private access",
  "admin-project": "Manage workspaces",
  "admin-member": "Invite users",
  "admin-cli-token": "Create CLI access",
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
  const handleRecordClick = useCallback(() => {
    const browser = detectBrowser();

    if (browser === "unsupported") {
      setShowUnsupportedDialog(true);
      return;
    }

    const url = browser === "edge" ? EDGE_ADDONS_URL : CHROME_WEB_STORE_URL;
    window.open(url, "_blank");
  }, []);

  const sections = CREATE_GROUPS.map((group) => ({
    ...group,
    actions: createActionsFor(group.id).filter((action) => !action.gate || capabilities[CAPABILITY_FLAG[action.gate]]),
  })).filter((section) => section.actions.length > 0);

  return (
    <div className="mx-auto mt-3 p-4">
      <h1 className="sr-only">Create</h1>
      {sections.length === 0 && (
        <p className="text-muted-foreground text-sm">
          You have view access in this project, so there is nothing to create here. Ask a project admin for editor access.
        </p>
      )}
      {sections.map(({ id, heading, actions }) => (
        <section key={id} className="mb-6 last:mb-2">
          <div className="mb-3 pl-1">
            <h2 className="text-md font-semibold">{heading}</h2>
            <p className="text-muted-foreground mt-0.5 text-sm">{GROUP_HELP[id]}</p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
            {actions.map(({ id: actionId, title, url, icon: Icon, text }) => (
              <CreateCard
                key={actionId}
                icon={<Icon className={`size-5 ${text}`} />}
                // Under "Create test" the word "Test" on every card says nothing.
                title={id === "tests" ? title.replace(/ Test$/, "") : title}
                description={DESCRIPTIONS[actionId]}
                onClick={() => router.push(url)}
              />
            ))}
            {id === "tests" && (
              <CreateCard
                icon={<Video size={20} className="text-automate" />}
                title="Record"
                description="Capture a browser flow"
                onClick={handleRecordClick}
                className="border-dashed"
              />
            )}
          </div>
        </section>
      ))}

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
    </div>
  );
}
