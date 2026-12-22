"use client";

import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { useRouter } from "next/navigation";
import { useSession } from "@/utils/auth-client";

interface RunStatusListenerProps {
  runId: string;
  status: string;
	  onStatusUpdate?: (
	    status: string,
	    reportUrl?: string,
	    duration?: string,
	    errorDetails?: string | null
	  ) => void;
}

export function RunStatusListener({
  runId,
  status,
  onStatusUpdate,
}: RunStatusListenerProps) {
  const router = useRouter();
  const { refetch: recheckSession } = useSession();
  const eventSourceRef = useRef<EventSource | null>(null);
  const hasShownToastRef = useRef<boolean>(false);
  const loadingToastIdRef = useRef<string | number | null>(null);
  // Read through a ref: the parent's callback changes on every status update, and re-running the effect for it
  // would reconnect and cancel the refreshes scheduled after a terminal event.
  const onStatusUpdateRef = useRef(onStatusUpdate);
  useEffect(() => {
    onStatusUpdateRef.current = onStatusUpdate;
  }, [onStatusUpdate]);

  // Refreshes after a terminal event. They outlive a non-final status change (a stale refresh can report
  // "running" after the final event), and stop on a final status, a different run or unmount.
  const terminalTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => {
    const timers = terminalTimersRef.current;
    return () => {
      timers.forEach(clearTimeout);
      timers.length = 0;
    };
  }, [runId]);

  useEffect(() => {
    // Clean up any existing loading toast when unmounting
    return () => {
      if (loadingToastIdRef.current) {
        toast.dismiss(loadingToastIdRef.current);
        loadingToastIdRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    // If the run is already in a terminal state, don't set up SSE
    if (
      status === "completed" ||
	      status === "failed" ||
	      status === "passed" ||
	      status === "error" ||
	      status === "blocked"
    ) {
      terminalTimersRef.current.forEach(clearTimeout);
      terminalTimersRef.current.length = 0;
      // Dismiss any existing loading toast
      if (loadingToastIdRef.current) {
        toast.dismiss(loadingToastIdRef.current);
        loadingToastIdRef.current = null;
      }

      return;
    }

    // Do not show loading toast - handled by JobContext
    let retryDelayMs = 2000;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let isDisposed = false;
    let hasReachedTerminal = false;
    let hasReconnected = false;
    // EventSource hides the HTTP status, so a stream rejected for good (permission lost) is told apart by failing
    // repeatedly without ever staying up; give up after this many tries (about four minutes of backoff).
    const maxFailedAttempts = 10;
    let failedAttempts = 0;
    let openedAt = 0;

    // Clean up function
    const cleanupSSE = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };

    // Establish SSE connection to global job status events
    // This listens for status updates for this specific runId
    const connect = () => {
      const eventSource = new EventSource(`/api/job-status/events`);
      eventSourceRef.current = eventSource;

      // The stream sends no current state, so a run that finished while we were away is only seen on refresh.
      // The backoff resets only after a connection that stayed up, so a stream that keeps dropping (even one that
      // delivers other runs' events first) reconnects, and refreshes, ever more slowly.
      eventSource.onopen = () => {
        openedAt = Date.now();
        if (hasReconnected) router.refresh();
      };

      // Reset toast flag on new connection
      hasShownToastRef.current = false;

      eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);

        // Filter: Only process events for this specific runId
        if (data.runId !== runId) {
          return;
        }

	        // Notify parent component of status updates - now with duration
	        if (data.status) {
	          onStatusUpdateRef.current?.(data.status, data.s3Url, data.duration, data.errorDetails);
	        }

        // Handle terminal statuses
        if (
          (data.status === "completed" ||
	            data.status === "failed" ||
	            data.status === "passed" ||
	            data.status === "error" ||
	            data.status === "blocked") &&
          !hasShownToastRef.current
        ) {
          // First dismiss the loading toast if it exists
          if (loadingToastIdRef.current) {
            toast.dismiss(loadingToastIdRef.current);
            loadingToastIdRef.current = null;
          }

          // Mark as shown to prevent duplicates
          hasShownToastRef.current = true;
          hasReachedTerminal = true;

          // No toast notifications here - handled by JobContext

          // Close SSE connection after terminal status
          cleanupSSE();

          // Refresh page data to show updated statuses. A refresh can still return the old status (a lagging read),
          // which leaves this listener closed on a stale page, so try a few more times until the page shows the
          // final status.
          for (const delay of [500, 3000, 10000]) {
            terminalTimersRef.current.push(setTimeout(() => router.refresh(), delay));
          }
        }
      } catch (error) {
        console.error(`[RunStatusListener] Error parsing message:`, error);
      }
    };

      eventSource.onerror = (error) => {
        console.error(`[RunStatusListener] SSE error:`, error);
        if (isDisposed || hasReachedTerminal) return;

        // Dismiss the loading toast on error
        if (loadingToastIdRef.current) {
          toast.dismiss(loadingToastIdRef.current);
          loadingToastIdRef.current = null;
        }

        // EventSource retries on its own only while open; close it so a
        // reconnecting stream survives a network blip with our own backoff.
        eventSource.close();
        if (eventSourceRef.current === eventSource) {
          eventSourceRef.current = null;
        }

        if (reconnectTimer) return;
        if (openedAt && Date.now() - openedAt >= 30000) {
          retryDelayMs = 2000;
          failedAttempts = 0;
        }
        if (++failedAttempts > maxFailedAttempts) {
          // The stream sends no current state; one last refresh shows a run that finished while it was down.
          router.refresh();
          return;
        }
        // An expired session is rejected on every try. Checking it lets AuthGuard send the person to sign in,
        // which unmounts this page; the first failure is usually a dropped stream, so it is not checked.
        if (failedAttempts > 1) void recheckSession();
        openedAt = 0;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!isDisposed && !hasReachedTerminal) {
            hasReconnected = true;
            connect();
          }
        }, retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * 2, 30000);
      };
    };

    connect();

    // Clean up on unmount
    return () => {
      isDisposed = true;
      // Dismiss the loading toast when unmounting
      if (loadingToastIdRef.current) {
        toast.dismiss(loadingToastIdRef.current);
        loadingToastIdRef.current = null;
      }
      cleanupSSE();
    };
  }, [runId, status, router, recheckSession]);

  // Component doesn't render anything visible
  return null;
}
