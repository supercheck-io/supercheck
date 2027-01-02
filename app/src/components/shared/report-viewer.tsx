import {
  ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AlertCircle, Loader2Icon, FileText, Maximize2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import Link from "next/link";
import { PlaywrightLogo } from "../logo/playwright-logo";
import { TimeoutErrorPage } from "./timeout-error-page";
import { TimeoutErrorInfo } from "@/lib/timeout-utils";
import {
  CancellationErrorPage,
  CancellationErrorInfo,
} from "./cancellation-error-page";
import { useTheme } from "next-themes";

// Static error page component - defined outside to avoid recreation each render
function StaticErrorPage({
  title,
  message,
  backToUrl,
  backToLabel,
  hideReloadButton,
  onReload,
}: {
  title: string;
  message: string;
  backToUrl?: string;
  backToLabel?: string;
  hideReloadButton?: boolean;
  onReload?: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center w-full h-full p-8">
      <div className="flex flex-col items-center text-center max-w-md">
        <AlertCircle className="h-16 w-16 text-red-500 mb-4" />
        <h1 className="text-3xl font-bold mb-2">{title}</h1>
        <p className="text-muted-foreground mb-6 [overflow-wrap:anywhere]">{message}</p>
        <div className="flex gap-4">
          {backToUrl && (
            <Link
              href={backToUrl}
              className="inline-flex items-center justify-center rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 bg-primary text-primary-foreground hover:bg-primary/90 h-10 px-4 py-2"
            >
              {backToLabel || "Back"}
            </Link>
          )}
          {!hideReloadButton && (
            <Button
              onClick={() => {
                // Retry the load in place; a full page reload loses the playground's run state.
                if (onReload) {
                  onReload();
                  return;
                }
                window.location.reload();
              }}
              className="bg-primary text-primary-foreground hover:bg-primary/90"
            >
              Reload report
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

interface ReportViewerProps {
  reportUrl: string | null;
  isRunning?: boolean;
  backToLabel?: string;
  backToUrl?: string;
  containerClassName?: string;
  iframeClassName?: string;
  loadingMessage?: string;
  hideEmptyMessage?: boolean;
  hideFullscreenButton?: boolean;
  hideReloadButton?: boolean;
  iframeDecorators?: Array<(iframe: HTMLIFrameElement) => void>;
  fullscreenIframeDecorators?: Array<(iframe: HTMLIFrameElement) => void>;
  fullscreenHeader?: ReactNode;
  isK6Report?: boolean;
  /** Why the run failed; shown in place of a report error when the failed run has no report. */
  failureReason?: string | null;
}

const MAX_TRANSIENT_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 1200;

// The API answers 202 while the worker is still writing the report to storage.
const GENERATING_POLL_MAX_MS = 120_000;
const GENERATING_POLL_INITIAL_DELAY_MS = 1000;
const GENERATING_POLL_MAX_DELAY_MS = 10_000;
const GENERATING_PROBE_TIMEOUT_MS = 15_000;

const isTransientReportError = (message: string): boolean => {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("report not ready") ||
    normalized.includes("still running") ||
    normalized.includes("object not found")
  );
};

export function ReportViewer({
  reportUrl,
  isRunning = false,
  backToLabel,
  backToUrl,
  containerClassName = "w-full h-full relative",
  iframeClassName = "w-full h-full",
  loadingMessage = "Loading report...",
  hideEmptyMessage = false,
  hideFullscreenButton = false,
  hideReloadButton = false,
  iframeDecorators,
  fullscreenIframeDecorators,
  fullscreenHeader,
  isK6Report = false,
  failureReason,
}: ReportViewerProps) {
  const { resolvedTheme } = useTheme();
  const isDarkMode = resolvedTheme === "dark";
  const [isReportLoading, setIsReportLoading] = useState(!!reportUrl);
  const [reportError, setReportError] = useState<string | null>(null);
  const [iframeError, setIframeError] = useState(false);
  const [currentReportUrl, setCurrentReportUrl] = useState<string | null>(
    reportUrl
  );
  const [isValidationError, setIsValidationError] = useState(false);
  const [showFullscreen, setShowFullscreen] = useState(false);
  const [timeoutInfo, setTimeoutInfo] = useState<TimeoutErrorInfo | null>(null);
  const [cancellationInfo, setCancellationInfo] =
    useState<CancellationErrorInfo | null>(null);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [retryNonce, setRetryNonce] = useState(0);
  // Tracks the URL the last availability check settled on, so a new report holds the iframe back
  // until it is available instead of rendering the API's 202 JSON as the report.
  const [reportAvailability, setReportAvailability] = useState<{
    url: string;
    state: "generating" | "ready";
  } | null>(null);
  // Set when the report was still generating at the wait limit: only then does Reload re-check in place.
  const [generationTimedOut, setGenerationTimedOut] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const fullscreenIframeRef = useRef<HTMLIFrameElement>(null);
  const prevReportUrl = useRef<string | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Extract base URL (without query params) for comparison to detect actual report changes
  const getBaseUrl = useCallback((url: string | null): string | null => {
    if (!url) return null;
    return url.split("?")[0];
  }, []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const scheduleTransientRetry = useCallback((): boolean => {
    if (!currentReportUrl || retryAttempt >= MAX_TRANSIENT_RETRIES) {
      return false;
    }

    const nextAttempt = retryAttempt + 1;
    setRetryAttempt(nextAttempt);
    setIframeError(false);
    setReportError(null);
    setTimeoutInfo(null);
    setCancellationInfo(null);
    setIsReportLoading(true);

    clearRetryTimer();
    retryTimerRef.current = setTimeout(() => {
      setRetryNonce(Date.now());
      retryTimerRef.current = null;
    }, RETRY_BASE_DELAY_MS * nextAttempt);

    return true;
  }, [clearRetryTimer, currentReportUrl, retryAttempt]);

  const iframeSrc = useMemo(() => {
    if (!currentReportUrl) {
      return undefined;
    }
    if (retryNonce === 0) {
      return currentReportUrl;
    }
    const separator = currentReportUrl.includes("?") ? "&" : "?";
    return `${currentReportUrl}${separator}rvRetry=${retryNonce}`;
  }, [currentReportUrl, retryNonce]);

  // Update URL when prop changes - deferred to avoid synchronous setState
  useEffect(() => {
    // Only run when reportUrl actually changes (ignore query param differences like ?t=)
    // This prevents refetching the same report on component remounts (e.g., tab switches)
    const prevBase = getBaseUrl(prevReportUrl.current);
    const currentBase = getBaseUrl(reportUrl);

    if (currentBase === prevBase) {
      return;
    }
    prevReportUrl.current = reportUrl;

    clearRetryTimer();

    const pendingUpdate = setTimeout(() => {
      if (reportUrl) {
        // Use URL as-is from the caller; the server sets Cache-Control (private, no-store).
        setCurrentReportUrl(reportUrl);
        setIsReportLoading(true);
        setGenerationTimedOut(false);
        setIframeError(false);
        setReportError(null);
        setTimeoutInfo(null);
        setCancellationInfo(null);
        setRetryAttempt(0);
        setRetryNonce(0);
      } else {
        setCurrentReportUrl(null);
        setRetryAttempt(0);
        setRetryNonce(0);
      }
    }, 0);

    return () => {
      clearTimeout(pendingUpdate);
    };
  }, [clearRetryTimer, reportUrl, getBaseUrl]);

  useEffect(() => {
    return () => {
      clearRetryTimer();
    };
  }, [clearRetryTimer]);

  // Poll while the report is still being generated: the API answers 202 until the worker has
  // written it, and loading the iframe in the meantime would show that JSON body as an error.
  // While the run is still executing the viewer shows its running state instead.
  useEffect(() => {
    if (!currentReportUrl || isRunning) {
      return;
    }

    const controller = new AbortController();
    const deadline = Date.now() + GENERATING_POLL_MAX_MS;
    let delay = GENERATING_POLL_INITIAL_DELAY_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;

    // The report is available: let the iframe load it.
    const showFrame = () => {
      setReportAvailability({ url: currentReportUrl, state: "ready" });
    };

    const check = async () => {
      let status: number;
      // A probe that hangs must not outlive the deadline: it is aborted and counts as still generating.
      const probe = new AbortController();
      const abortProbe = () => probe.abort();
      controller.signal.addEventListener("abort", abortProbe);
      const probeTimer = setTimeout(abortProbe, Math.max(0, Math.min(GENERATING_PROBE_TIMEOUT_MS, deadline - Date.now())));
      try {
        const response = await fetch(currentReportUrl, {
          cache: "no-store",
          // Only the status matters; a range stops the probe from downloading the whole report.
          headers: { Range: "bytes=0-0" },
          signal: probe.signal,
        });
        status = response.status;
      } catch {
        if (controller.signal.aborted) return;
        if (!probe.signal.aborted) {
          // Offline or cross-origin: let the iframe try and report the failure as before.
          showFrame();
          return;
        }
        status = 202;
      } finally {
        clearTimeout(probeTimer);
        controller.signal.removeEventListener("abort", abortProbe);
      }

      if (controller.signal.aborted) {
        return;
      }

      if (status !== 202) {
        showFrame();
        return;
      }

      if (Date.now() >= deadline) {
        setReportAvailability(null);
        setGenerationTimedOut(true);
        setIsReportLoading(false);
        setIframeError(true);
        setReportError(
          hideReloadButton
            ? "The report is still being generated. Close and reopen it to check again."
            : "The report is still being generated. Reload to check again."
        );
        return;
      }

      setReportAvailability({ url: currentReportUrl, state: "generating" });
      setIsReportLoading(true);
      delay = Math.min(delay * 2, GENERATING_POLL_MAX_DELAY_MS);
      timer = setTimeout(check, delay);
    };

    void check();

    return () => {
      controller.abort();
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [currentReportUrl, retryNonce, isRunning, hideReloadButton]);

  const isGenerating =
    reportAvailability?.url === currentReportUrl &&
    reportAvailability.state === "generating";
  const showReportFrame =
    reportAvailability?.url === currentReportUrl &&
    reportAvailability.state === "ready";

  const reloadReport = useCallback(() => {
    setGenerationTimedOut(false);
    setIsReportLoading(true);
    setReportAvailability(null);
    setIframeError(false);
    setIsValidationError(false);
    setReportError(null);
    setTimeoutInfo(null);
    setCancellationInfo(null);
    setRetryAttempt(0);
    setRetryNonce(Date.now());
  }, []);

  // Hide external link button in Playwright trace viewer
  // This prevents users from opening snapshots in a new tab outside of Supercheck
  // Note: Due to CORS restrictions, we can't directly modify cross-origin iframe content
  // Instead, we use a CSS approach that targets elements via attribute selectors
  // and also try direct DOM manipulation for same-origin iframes
  const hideExternalLinkButton = useCallback(
    (iframe: HTMLIFrameElement | null) => {
      if (!iframe) return;

      try {
        // First, try to access contentDocument (works for same-origin only)
        const doc = iframe.contentDocument;
        if (doc) {
          const styleId = "supercheck-hide-external-link";
          if (!doc.getElementById(styleId)) {
            const style = doc.createElement("style");
            style.id = styleId;
            // Comprehensive selectors to hide external link buttons
            style.textContent = `
              /* Hide external link button in trace viewer toolbar */
              button.toolbar-button.link-external,
              button[title="Open snapshot in a new tab"],
              button[title*="external"],
              button[title*="new tab"],
              .codicon.codicon-link-external,
              .codicon-link-external,
              [class*="link-external"],
              /* Target by aria-label as well */
              button[aria-label*="external"],
              button[aria-label*="new tab"],
              /* Target toolbar buttons with external link icon */
              .toolbar-button svg[class*="external"],
              .toolbar-button .codicon-link-external,
              /* Hide the entire button if it contains external link icon */
              button:has(.codicon-link-external),
              button:has(svg[class*="external"]) {
                display: none !important;
                visibility: hidden !important;
                pointer-events: none !important;
                width: 0 !important;
                height: 0 !important;
                overflow: hidden !important;
              }
            `;
            doc.head?.appendChild(style);
          }

          // Also try to directly remove the elements
          const selectors = [
            "button.toolbar-button.link-external",
            'button[title="Open snapshot in a new tab"]',
            ".codicon.codicon-link-external",
            'button[title*="external"]',
          ];

          selectors.forEach((selector) => {
            try {
              const elements = doc.querySelectorAll(selector);
              elements.forEach((el) => {
                (el as HTMLElement).style.display = "none";
                (el as HTMLElement).style.visibility = "hidden";
              });
            } catch {
              // Ignore errors for individual selectors
            }
          });
        }
      } catch {
        // Silently ignore CORS errors when accessing cross-origin iframes
        // For cross-origin iframes, we rely on sandbox restrictions
      }
    },
    []
  );

  const applyDecorators = useCallback(
    (
      iframe: HTMLIFrameElement | null,
      decorators: Array<(iframe: HTMLIFrameElement) => void>
    ) => {
      if (!iframe) return;

      // Always hide external link button
      hideExternalLinkButton(iframe);

      if (!decorators.length) return;

      for (const decorate of decorators) {
        try {
          decorate(iframe);
        } catch (error) {
          console.error("ReportViewer: iframe decorator failed", error);
        }
      }
    },
    [hideExternalLinkButton]
  );

  const resolvedIframeDecorators = useMemo(
    () => iframeDecorators ?? [],
    [iframeDecorators]
  );
  const resolvedFullscreenDecorators = useMemo(
    () => fullscreenIframeDecorators ?? resolvedIframeDecorators,
    [fullscreenIframeDecorators, resolvedIframeDecorators]
  );

  // Remove external buttons from main iframe
  useEffect(() => {
    if (!currentReportUrl || isReportLoading) {
      return;
    }

    let attempts = 0;
    const run = () => {
      attempts += 1;
      applyDecorators(iframeRef.current, resolvedIframeDecorators);
      if (attempts >= 12) {
        clearInterval(interval);
      }
    };

    run();
    const interval = setInterval(run, 200);

    return () => clearInterval(interval);
  }, [
    currentReportUrl,
    isReportLoading,
    applyDecorators,
    resolvedIframeDecorators,
  ]);

  // Remove external buttons from fullscreen iframe
  useEffect(() => {
    if (!showFullscreen || !currentReportUrl) {
      return;
    }

    let attempts = 0;
    const run = () => {
      attempts += 1;
      applyDecorators(
        fullscreenIframeRef.current,
        resolvedFullscreenDecorators
      );
      if (attempts >= 12) {
        clearInterval(interval);
      }
    };

    run();
    const interval = setInterval(run, 200);

    return () => clearInterval(interval);
  }, [
    showFullscreen,
    currentReportUrl,
    applyDecorators,
    resolvedFullscreenDecorators,
  ]);

  // Safety timeout to prevent loading state from getting stuck.
  // Polling for a report that is still being generated has its own deadline.
  // The run's own wait is not a load: the clock starts once the run has ended.
  useEffect(() => {
    if (isReportLoading && !isGenerating && !isRunning) {
      const safetyTimeout = setTimeout(() => {
        // If the iframe failed silently, set error state
        if (currentReportUrl && !iframeError) {
          if (scheduleTransientRetry()) {
            return;
          }

          setIsReportLoading(false);
          setIframeError(true);
          setReportError(
            "Report loading timed out. The report server might be unreachable."
          );
        }
      }, 30000); // 30 second timeout (accounts for S3/R2 network latency in production)

      return () => {
        clearTimeout(safetyTimeout);
      };
    }
  }, [isReportLoading, isGenerating, isRunning, currentReportUrl, iframeError, scheduleTransientRetry]);

  // Loading state when the test is running - prioritize this check
  if (isRunning) {
    return (
      <div className={containerClassName}>
        <div className="w-full h-full flex items-center justify-center bg-card">
          <div className="flex flex-col items-center gap-2 text-muted-foreground">
            <Loader2Icon className="h-12 w-12 animate-spin" />
            <p className="text-muted-foreground text-lg">
              Please wait, running script...
            </p>
          </div>
        </div>
      </div>
    );
  }

  // Empty state when no report is available - check this after isRunning
  if (!currentReportUrl && !isRunning) {
    return (
      <div className={containerClassName}>
        <div className="w-full h-full flex items-center justify-center bg-card">
          <div className="flex flex-col items-center gap-3 text-muted-foreground ">
            {!hideEmptyMessage && (
              <>
                <FileText className="h-10 w-10" />
                <p>Run the script to view the report</p>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Error state - only show if it's not a validation error
  // A finished run that failed without a report has nothing to wait for: show why at once.
  if ((iframeError && !isValidationError) || failureReason) {
    // Show cancellation-specific error page if cancellation detected
    if (cancellationInfo?.isCancelled) {
      return (
        <div className={containerClassName}>
          <CancellationErrorPage
            cancellationInfo={cancellationInfo}
            backToLabel={backToLabel}
            backToUrl={backToUrl}
            containerClassName={containerClassName}
            isK6={isK6Report}
          />
        </div>
      );
    }

    // Show timeout-specific error page if timeout detected
    if (timeoutInfo?.isTimeout) {
      return (
        <div className={containerClassName}>
          <TimeoutErrorPage
            timeoutInfo={timeoutInfo}
            backToLabel={backToLabel}
            backToUrl={backToUrl}
            containerClassName={containerClassName}
          />
        </div>
      );
    }

    // Show regular error page for non-timeout errors
    return (
      <div className={containerClassName}>
        <StaticErrorPage
          title={failureReason ? "Run failed" : "Report not found"}
          message={
            failureReason ||
            reportError ||
            "Test results not found or have been removed."
          }
          backToUrl={backToUrl}
          backToLabel={backToLabel}
          hideReloadButton={hideReloadButton}
          // Other errors reload the page, which also refetches the run.
          onReload={generationTimedOut ? reloadReport : undefined}
        />
      </div>
    );
  }

  // Main report iframe with loading state
  return (
    <div className={containerClassName} data-sentry-block>
      {(isReportLoading || isGenerating) && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-card">
          <Loader2Icon className="h-12 w-12 animate-spin mb-2 text-muted-foreground" />
          <p className="text-lg text-muted-foreground">
            {isGenerating ? "Generating report…" : loadingMessage}
          </p>
        </div>
      )}

      <div className="flex flex-col h-full w-full">
        {currentReportUrl &&
          !isReportLoading &&
          !iframeError &&
          !hideFullscreenButton && (
            // Never over the report: the k6 view has a header row for it, a Playwright report fills its own first row.
            <div className={isK6Report ? "absolute top-3 right-3 z-10" : "flex shrink-0 justify-end px-2 pt-2"}>
              <Button
                aria-label="Open report in full screen"
                size="sm"
                className="cursor-pointer flex items-center gap-1 bg-secondary hover:bg-secondary/90"
                onClick={() => setShowFullscreen(true)}
              >
                <Maximize2 className="h-4 w-4 text-secondary-foreground" />
              </Button>
            </div>
          )}

        {currentReportUrl && showReportFrame && (
          <iframe
            ref={iframeRef}
            key={iframeSrc}
            src={iframeSrc}
            className={`${iframeClassName} ${isReportLoading ? "opacity-0 pointer-events-none" : "opacity-100"
              } ${isValidationError ? "h-4/5 flex-grow" : "min-h-0 flex-1"} ${!isK6Report ? "bg-card" : ""}`}
            sandbox="allow-same-origin allow-scripts allow-forms allow-downloads"
            style={{
              visibility: isReportLoading ? "hidden" : "visible",
              transition: "opacity 0.3s ease-in-out",
              filter:
                isK6Report && isDarkMode
                  ? "brightness(0.90) invert(1) hue-rotate(180deg)"
                  : "none",
            }}
            title="Report"
            onLoad={(e) => {
              const iframe = e.target as HTMLIFrameElement;
              try {
                // Verify we can access the contentWindow - if not, it's likely a CORS issue
                if (!iframe.contentWindow) {
                  console.error(
                    "ReportViewer: Cannot access iframe contentWindow - likely CORS issue"
                  );
                  setReportError(
                    "Cannot load report due to security restrictions. The report may be on a different domain."
                  );
                  setIframeError(true);
                  setIsValidationError(false);
                  setIsReportLoading(false);
                  return;
                }

                // A sandboxed report (k6) runs in an opaque origin and cannot be read; it loaded, so show it.
                if (!iframe.contentDocument) {
                  setIsReportLoading(false);
                  return;
                }

                // Check for JSON error response by examining body content
                if (iframe.contentWindow?.document.body.textContent) {
                  const bodyText =
                    iframe.contentWindow.document.body.textContent;
                  const pageTitle = iframe.contentDocument?.title || "";

                  // Check for validation error page - allow these to display normally
                  if (
                    pageTitle.includes("Validation Error") ||
                    bodyText.includes("Test Validation Failed")
                  ) {
                    setIsValidationError(true);
                    setIframeError(false);
                    setIsReportLoading(false);
                    return;
                  }

                  // Check for other error status codes in the URL or HTML
                  if (
                    iframe.contentDocument?.title?.includes("Error") ||
                    iframe.contentDocument?.title?.includes("404") ||
                    iframe.contentDocument?.title?.includes("Not Found")
                  ) {
                    console.error(
                      "ReportViewer: Error page detected in iframe"
                    );
                    setReportError("The test report could not be found.");
                    setIframeError(true);
                    setIsValidationError(false);
                    setIsReportLoading(false);
                    return;
                  }

                  // Check for JSON error response
                  if (
                    bodyText.includes('"error"') &&
                    (bodyText.includes('"message"') ||
                      bodyText.includes('"details"'))
                  ) {
                    try {
                      const errorData = JSON.parse(bodyText);
                      const errorMessage =
                        errorData.message ||
                        errorData.details ||
                        errorData.error ||
                        "Unknown error";

                      if (isTransientReportError(errorMessage)) {
                        if (scheduleTransientRetry()) {
                          return;
                        }
                      }

                      // Check if this is a cancellation error
                      if (
                        errorData.cancellationInfo &&
                        errorData.cancellationInfo.isCancelled
                      ) {
                        setCancellationInfo(errorData.cancellationInfo);
                      }
                      // Check if this is a timeout error based on the API response
                      else if (
                        errorData.timeoutInfo &&
                        errorData.timeoutInfo.isTimeout
                      ) {
                        setTimeoutInfo(errorData.timeoutInfo);
                      } else {
                        setReportError(errorMessage);
                      }

                      setIframeError(true);
                      setIsValidationError(false);
                      setIsReportLoading(false);
                      return;
                    } catch (e) {
                      // Not valid JSON, continue with normal display
                      console.error("ReportViewer: Error parsing JSON:", e);
                    }
                  }
                }

                // The HTML report registers no service worker; the trace viewer
                // registers its own when a trace is opened.
                setIsReportLoading(false);
              } catch (loadError) {
                console.error(
                  "ReportViewer: Error in onLoad event:",
                  loadError
                );
                setIsReportLoading(false);
                // Set error state on any unexpected error
                setReportError(
                  "Failed to load test report. Please try refreshing the page."
                );
                setIframeError(true);
              }
            }}
            onError={(e) => {
              console.error("ReportViewer: iframe onError triggered", e);
              if (!scheduleTransientRetry()) {
                setIsReportLoading(false);
                setReportError(
                  "Failed to load test report. The report server might be unreachable."
                );
                setIframeError(true);
              }
            }}
          />
        )}

        {isValidationError && !isReportLoading && (
          <div className="px-6 py-4 border-t">
            <div className="flex items-center gap-2 mb-2">
              <AlertCircle className="h-5 w-5 text-amber-500" />
              <h3 className="text-base font-medium">Action required</h3>
            </div>
            <p className="text-sm">
              Please edit the script to fix the validation error shown above.
              You cannot run the script until this issue is resolved.
            </p>
          </div>
        )}
      </div>

      {/* Manual fullscreen implementation */}
      {showFullscreen && currentReportUrl && (
        <div
          className={`fixed inset-0 z-50 backdrop-blur-sm ${isK6Report && !isDarkMode ? "" : "bg-card/80"
            }`}
        >
          <div
            className={`fixed inset-8 rounded-lg shadow-lg flex flex-col overflow-hidden border ${isK6Report && !isDarkMode ? "bg-white" : "bg-card"
              }`}
          >
            <div className="p-4 border-b flex items-center justify-between">
              <div className="flex items-center gap-2">
                {fullscreenHeader ?? (
                  <>
                    <PlaywrightLogo width={36} height={36} />
                    <h2 className="text-xl font-semibold">Report</h2>
                  </>
                )}
              </div>
              <Button
                aria-label="Close full screen"
                className="cursor-pointer bg-secondary hover:bg-secondary/90"
                size="sm"
                onClick={() => setShowFullscreen(false)}
              >
                <X className="h-4 w-4 text-secondary-foreground" />
              </Button>
            </div>
            <div className="flex-grow overflow-hidden">
              <iframe
                ref={fullscreenIframeRef}
                src={iframeSrc}
                className="w-full h-full border-0"
                sandbox="allow-same-origin allow-scripts allow-forms allow-downloads"
                title="Fullscreen report"
                style={{
                  filter:
                    isK6Report && isDarkMode
                      ? "brightness(0.90) invert(1) hue-rotate(180deg)"
                      : "none",
                }}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
