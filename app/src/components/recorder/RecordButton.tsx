"use client";

import { useState, useCallback, useEffect } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Video, Download, ExternalLink, RefreshCw, MousePointerClick, Circle, Chrome, Copy, Check } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import { SupercheckLogo } from "@/components/logo/supercheck-logo";
import { ACTION_ICON } from "@/lib/action-icons";

interface RecordButtonProps {
  projectId: string;
  requirementId?: string;
  testName?: string;
  targetUrl?: string;
  variant?: "default" | "outline" | "ghost" | "secondary";
  size?: "default" | "sm" | "lg" | "icon";
  className?: string;
  children?: React.ReactNode;
}

// Extension API interface exposed by content script
interface SupercheckRecorderAPI {
  version: string;
  isConnected: () => Promise<boolean>;
  storeRecordingContext: (payload: Record<string, unknown>) => Promise<void>;
}

// Get the extension API from window (set by content script)
function getExtensionAPI(): SupercheckRecorderAPI | null {
  return (window as any).__SUPERCHECK_RECORDER__ || null;
}

// Detect browser type
function detectBrowser(): 'chrome' | 'edge' | 'unsupported' {
  if (typeof navigator === 'undefined') return 'unsupported';

  const userAgent = navigator.userAgent.toLowerCase();

  // Edge uses "edg" in user agent
  if (userAgent.includes('edg')) return 'edge';

  // Chrome - must check after Edge since Edge also contains Chrome
  if (userAgent.includes('chrome') && !userAgent.includes('edg')) return 'chrome';

  // All other browsers (Safari, Firefox, etc.) are unsupported
  return 'unsupported';
}

// Extension URLs
const CHROME_WEB_STORE_URL = "https://chromewebstore.google.com/detail/supercheck-recorder/gfmbcelfhhfmifdkccnbgdadibdfhioe";
const EDGE_ADDONS_URL = "https://microsoftedge.microsoft.com/addons/detail/supercheck-recorder/ngmlkgfgmdnfpddohcbfdgihennolnem";

export function RecordButton({
  projectId,
  requirementId,
  testName,
  targetUrl,
  variant = "default",
  size = "default",
  className,
  children,
}: RecordButtonProps) {
  const [showInstallDialog, setShowInstallDialog] = useState(false);
  const [showRefreshDialog, setShowRefreshDialog] = useState(false);
  const [showClickExtensionDialog, setShowClickExtensionDialog] = useState(false);
  const [showUnsupportedDialog, setShowUnsupportedDialog] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [copiedOrigin, setCopiedOrigin] = useState(false);
  const [browser] = useState(() => detectBrowser());
  // The extension knows only app.supercheck.io; any other origin must be saved in its Options.
  const showInstanceUrl = typeof window !== "undefined" && window.location.origin !== "https://app.supercheck.io";

  // The content script reports an orphaned extension (for example right after
  // an update) so the user gets the refresh dialog instead of the install one.
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (
        event.source === window &&
        event.origin === window.location.origin &&
        event.data?.source === "supercheck-recorder" &&
        event.data?.type === "SUPERCHECK_REFRESH_REQUIRED"
      ) {
        setShowRefreshDialog(true);
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  const copyInstanceUrl = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(window.location.origin);
      setCopiedOrigin(true);
      window.setTimeout(() => setCopiedOrigin(false), 2000);
    } catch {
      // Clipboard access can be denied; the URL stays visible for manual copy.
    }
  }, []);

  const handleClick = useCallback(async () => {
    setIsStarting(true);

    try {
      // Check if browser is supported
      if (browser === 'unsupported') {
        setShowUnsupportedDialog(true);
        setIsStarting(false);
        return;
      }

      // Check if extension API is available on window
      const api = getExtensionAPI();

      if (!api) {
        setShowInstallDialog(true);
        setIsStarting(false);
        return;
      }

      // Verify the extension can communicate with its background
      const isConnected = await api.isConnected();

      if (!isConnected) {
        setShowRefreshDialog(true);
        setIsStarting(false);
        return;
      }

      // Store recording context in extension
      await api.storeRecordingContext({
        projectId,
        requirementId,
        testName: testName || `Recording ${new Date().toLocaleString()}`,
        targetUrl: targetUrl || 'about:blank',
        returnUrl: window.location.href,
      });

      // Show the instruction modal telling user to click extension icon
      setShowClickExtensionDialog(true);

      // Keep button disabled for a bit longer to prevent rapid re-clicks
      await new Promise(resolve => setTimeout(resolve, 500));
    } catch (error) {
      console.error("[RecordButton] Failed to prepare recording:", error);
      toast.error(error instanceof Error ? error.message : "Failed to prepare recording");
    } finally {
      setIsStarting(false);
    }
  }, [projectId, requirementId, testName, targetUrl, browser]);

  // Get the install URL based on current browser
  const getInstallUrl = () => {
    if (browser === 'edge') return EDGE_ADDONS_URL;
    return CHROME_WEB_STORE_URL;
  };

  return (
    <>
      <Button
        variant={variant}
        size={size}
        onClick={handleClick}
        className={className}
        disabled={isStarting || !projectId}
      >
        {children || (
          <>
            <Video className="mr-2 h-4 w-4" />
            {isStarting ? "Preparing..." : "Record Browser Test"}
          </>
        )}
      </Button>

      {/* Install Extension Dialog */}
      <Dialog open={showInstallDialog} onOpenChange={setShowInstallDialog}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-3">
              <div className="flex items-center justify-center w-8 h-8 rounded-full bg-red-100 dark:bg-red-900/40">
                <Circle className="h-4 w-4 text-red-600 dark:text-red-400 fill-current" />
              </div>
              <span>Install Supercheck Recorder</span>
            </DialogTitle>
            <DialogDescription>
              Record browser interactions directly from {browser === 'edge' ? 'Edge' : 'Chrome'} (or any Chromium browser)
            </DialogDescription>
          </DialogHeader>

          <div className="py-4 space-y-4">
            <div className="rounded-lg border bg-muted/30 p-4">
              <ol className="text-sm space-y-3">
                <li className="flex items-start gap-3">
                  <span className="flex items-center justify-center w-5 h-5 rounded-full bg-primary text-primary-foreground text-xs font-medium shrink-0">1</span>
                  <span className="text-muted-foreground">Install the <strong className="text-foreground">{browser === 'edge' ? 'Edge' : 'Chrome'}</strong> extension from the store</span>
                </li>
                <li className="flex items-start gap-3">
                  <span className="flex items-center justify-center w-5 h-5 rounded-full bg-primary text-primary-foreground text-xs font-medium shrink-0">2</span>
                  <span className="text-muted-foreground">Refresh this page after installation</span>
                </li>
                <li className="flex items-start gap-3">
                  <span className="flex items-center justify-center w-5 h-5 rounded-full bg-primary text-primary-foreground text-xs font-medium shrink-0">3</span>
                  <span className="text-muted-foreground">Click the <strong className="text-foreground">Record</strong> button to start</span>
                </li>
              </ol>
            </div>

            <p className="text-xs text-muted-foreground text-center">
              Works with Chrome, Microsoft Edge, and other Chromium browsers
            </p>

            {showInstanceUrl && (
            <div className="rounded-lg border border-dashed p-4 space-y-2">
              <p className="text-sm font-medium">Already installed?</p>
              <p className="text-xs text-muted-foreground">
                Open the extension&apos;s <strong className="text-foreground">Options</strong> page,
                paste this URL, then reload this tab:
              </p>
              <div className="flex items-center gap-2">
                <code className="flex-1 truncate rounded-md bg-muted px-2 py-1.5 text-xs">
                  {typeof window !== "undefined" ? window.location.origin : ""}
                </code>
                <Button type="button" variant="outline" size="sm" onClick={copyInstanceUrl}>
                  {copiedOrigin ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className={`h-3.5 w-3.5 ${ACTION_ICON.copy}`} />
                  )}
                  <span className="ml-1.5">{copiedOrigin ? "Copied" : "Copy"}</span>
                </Button>
              </div>
            </div>
            )}
          </div>

          <DialogFooter className="flex-col sm:flex-row gap-2">
            <Button variant="outline" onClick={() => setShowInstallDialog(false)}>
              Cancel
            </Button>
            <Button asChild>
              <a
                href={getInstallUrl()}
                target="_blank"
                rel="noopener noreferrer"
              >
                <Download className="mr-2 h-4 w-4" />
                Install for {browser === 'edge' ? 'Edge' : 'Chrome'}
                <ExternalLink className="ml-2 h-3 w-3" />
              </a>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Refresh Required Dialog - shown when extension was updated */}
      <Dialog open={showRefreshDialog} onOpenChange={setShowRefreshDialog}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-3">
              <RefreshCw className="h-8 w-8 text-amber-500" />
              <span>Page Refresh Required</span>
            </DialogTitle>
          </DialogHeader>

          <div className="py-4">
            <p className="text-sm text-muted-foreground">
              The Supercheck Recorder extension was recently updated. Please refresh this page to reconnect.
            </p>
          </div>

          <DialogFooter className="flex-col sm:flex-row gap-2">
            <Button variant="outline" onClick={() => setShowRefreshDialog(false)}>
              Cancel
            </Button>
            <Button onClick={() => window.location.reload()}>
              <RefreshCw className="mr-2 h-4 w-4" />
              Refresh Page
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Click Extension Dialog - shown after recording context is stored */}
      <Dialog open={showClickExtensionDialog} onOpenChange={setShowClickExtensionDialog}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-3">
              <div className="flex items-center justify-center w-8 h-8 rounded-full bg-red-100 dark:bg-red-900/40">
                <Circle className="h-4 w-4 text-red-600 dark:text-red-400 fill-current animate-pulse" />
              </div>
              <span>Start Recording</span>
            </DialogTitle>
            <DialogDescription>
              Click the extension icon in your browser toolbar to begin recording
            </DialogDescription>
          </DialogHeader>

          <div className="py-4 space-y-4">
            {/* Visual click instruction */}
            <div className="flex items-center justify-center">
              <div className="flex items-center gap-2 rounded-lg border-2 border-dashed border-primary/30 bg-primary/5 p-4">
                <MousePointerClick className="h-6 w-6 text-primary animate-pulse" />
                <div className="flex items-center gap-2 rounded-md bg-background border px-3 py-2 shadow-sm">
                  <SupercheckLogo className="h-5 w-5" />
                  <span className="text-sm font-medium">Supercheck Recorder</span>
                </div>
              </div>
            </div>

            {/* Info card */}
            <div className="rounded-lg border bg-muted/30 p-4 space-y-2">
              <div className="flex items-start gap-3">
                <span className="flex items-center justify-center w-5 h-5 rounded-full bg-primary text-primary-foreground text-xs font-medium shrink-0 mt-0.5">1</span>
                <span className="text-sm text-muted-foreground">
                  Look for the <strong className="text-foreground">Supercheck icon</strong> in your browser&apos;s extension area
                </span>
              </div>
              <div className="flex items-start gap-3">
                <span className="flex items-center justify-center w-5 h-5 rounded-full bg-primary text-primary-foreground text-xs font-medium shrink-0 mt-0.5">2</span>
                <span className="text-sm text-muted-foreground">
                  Recording starts in a <strong className="text-foreground">new tab</strong>
                </span>
              </div>
              <div className="flex items-start gap-3">
                <span className="flex items-center justify-center w-5 h-5 rounded-full bg-primary text-primary-foreground text-xs font-medium shrink-0 mt-0.5">3</span>
                <span className="text-sm text-muted-foreground">
                  Click <strong className="text-foreground">Save</strong> when done
                </span>
              </div>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setShowClickExtensionDialog(false)} className="w-full">
              Cancel
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Unsupported Browser Dialog */}
      <Dialog open={showUnsupportedDialog} onOpenChange={setShowUnsupportedDialog}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-3">
              <div className="flex items-center justify-center w-8 h-8 rounded-full bg-amber-100 dark:bg-amber-900/40">
                <Chrome className="h-4 w-4 text-amber-600 dark:text-amber-400" />
              </div>
              <span>Browser Not Supported</span>
            </DialogTitle>
            <DialogDescription>
              The Supercheck Recorder extension requires a Chromium-based browser
            </DialogDescription>
          </DialogHeader>

          <div className="py-4 space-y-4">
            <div className="rounded-lg border bg-muted/50 p-4 space-y-3">
              <p className="text-sm font-medium">Supported Browsers:</p>
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-2">
                  <Chrome className="h-5 w-5 text-sky-500" />
                  <span className="text-sm">Google Chrome</span>
                </div>
                <div className="flex items-center gap-2">
                  <Chrome className="h-5 w-5 text-blue-500" />
                  <span className="text-sm">Microsoft Edge</span>
                </div>
              </div>
              <p className="text-xs text-muted-foreground mt-2">
                Also compatible with Brave, Opera, Vivaldi, and other Chromium-based browsers.
              </p>
            </div>

            <p className="text-sm text-muted-foreground">
              Please open Supercheck in a Chromium-based browser to use the browser recording feature.
            </p>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setShowUnsupportedDialog(false)} className="w-full">
              Got it
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
