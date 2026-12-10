"use client";

import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { useRouter } from "next/navigation";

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
  const eventSourceRef = useRef<EventSource | null>(null);
  const hasShownToastRef = useRef<boolean>(false);
  const loadingToastIdRef = useRef<string | number | null>(null);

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
      // The backoff resets only on a real message, so a stream that opens and drops at once cannot refresh in a loop.
      eventSource.onopen = () => {
        if (hasReconnected) router.refresh();
      };

      // Reset toast flag on new connection
      hasShownToastRef.current = false;

      eventSource.onmessage = (event) => {
      retryDelayMs = 2000;
      try {
        const data = JSON.parse(event.data);

        // Filter: Only process events for this specific runId
        if (data.runId !== runId) {
          return;
        }

	        // Notify parent component of status updates - now with duration
	        if (data.status && onStatusUpdate) {
	          onStatusUpdate(data.status, data.s3Url, data.duration, data.errorDetails);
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

          // Refresh page data to show updated statuses
          setTimeout(() => router.refresh(), 500);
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
  }, [runId, status, onStatusUpdate, router]);

  // Component doesn't render anything visible
  return null;
}
