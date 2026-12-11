import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { EventEmitter } from "node:events";
import { Queue, QueueEvents } from "bullmq";
import { and, eq } from "drizzle-orm";
import {
  getQueues,
  buildRedisOptions,
  PLAYWRIGHT_QUEUE,
  k6QueueName,
  monitorQueueName,
} from "@/lib/queue";
import { db } from "@/utils/db";
import { runs } from "@/db/schema";
import { createLogger } from "./logger/index";
import { watchConsumer } from "./consumer-watchdog";

// Long enough for a caller to subscribe after ready(); short enough that an aborted request does not hold Redis connections.
const READY_IDLE_GRACE_MS = 30_000;
// UUID validation regex - defined once to avoid duplication
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Create queue event hub logger
const eventHubLogger = createLogger({ module: 'queue-event-hub' }) as {
  debug: (data: unknown, msg?: string) => void;
  info: (data: unknown, msg?: string) => void;
  warn: (data: unknown, msg?: string) => void;
  error: (data: unknown, msg?: string) => void;
};

type QueueCategory = "job" | "test" | "monitor";

export type NormalizedQueueEvent = {
  category: QueueCategory;
  queue: string;
  event: "waiting" | "active" | "completed" | "failed" | "stalled";
  status: "running" | "passed" | "failed" | "error" | "blocked";
  queueJobId: string;
  entityId?: string;
  trigger?: string;
  timestamp: string;
  returnValue?: unknown;
  failedReason?: string;
};

type QueueEventName = NormalizedQueueEvent["event"];

interface QueueEventSource {
  category: QueueCategory;
  queueName: string;
  queue: Queue;
}

class QueueEventHub extends EventEmitter {
  private initialized = false;
  private readyPromise: Promise<void> | null = null;
  private queueEvents: QueueEvents[] = [];
  private closing = false;
  private refreshPromise: Promise<void> | null = null;
  private refreshGeneration = 0;
  private runMetaCache = new Map<string, { entityId?: string; trigger?: string }>();
  private static processListenersAttached = false;

  constructor() {
    super();
    this.setMaxListeners(0);

    // Only attach process listeners once per application lifecycle
    // This prevents MaxListenersExceededWarning in development with hot reloading
    if (!QueueEventHub.processListenersAttached) {
      QueueEventHub.processListenersAttached = true;

      process.once("exit", () => {
        void this.closeAll();
      });
      process.once("SIGINT", () => {
        void this.closeAll();
      });
      process.once("SIGTERM", () => {
        void this.closeAll();
      });
    }
  }

  /** QueueEvents exist only on demand: started by ready(), closed when the last subscriber leaves. */
  private start(): Promise<void> {
    this.readyPromise ??= this.initialize().catch((error) => {
      eventHubLogger.error({ err: error }, "Fatal error during initialization");
      this.readyPromise = null; // Let the next ready() retry
      this.initialized = false;
      throw error;
    });
    return this.readyPromise;
  }

  private async stopIfIdle(): Promise<void> {
    await this.readyPromise?.catch(() => undefined);
    // A subscriber may have arrived while initialization was pending.
    if (this.listenerCount("event") > 0 || this.closing || !this.readyPromise) return;
    this.readyPromise = null;
    this.initialized = false;
    this.runMetaCache.clear();
    await this.closeQueueEvents();
  }

  /**
   * Ensures queue event listeners are attached once.
   */
  private async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    this.initialized = true;

    try {
      const { playwrightQueues, k6Queues, monitorExecutionQueue } = await getQueues();

      const sources: QueueEventSource[] = [];
      
      // Add playwright global queue
      sources.push({
        category: "test", // Playwright queues handle both test and job execution
        queueName: PLAYWRIGHT_QUEUE,
        queue: playwrightQueues["global"],
      });
      
      // Add k6 queues for all dynamic locations
      for (const [region, queue] of Object.entries(k6Queues)) {
        sources.push({
          category: "job",
          queueName: k6QueueName(region),
          queue,
        });
      }

      // Add monitor queues for all dynamic locations
      for (const [region, queue] of Object.entries(monitorExecutionQueue)) {
        sources.push({
          category: "monitor",
          queueName: monitorQueueName(region),
          queue,
        });
      }

      await Promise.all(
        sources.map((source) => this.attachQueueEvents(source).catch((error) => {
          eventHubLogger.error({ err: error },
            `Failed to attach QueueEvents for ${source.queueName}`);
          // Don't throw - allow other queues to initialize
        }))
      );

      // Initialization complete - no info log needed (reduces log pollution)
    } catch (error) {
      eventHubLogger.error({ err: error }, "Failed to initialize");
      throw error;
    }
  }

  private async attachQueueEvents(source: QueueEventSource): Promise<void> {
    // Options let BullMQ own and close the dedicated blocking connection.
    const events = new QueueEvents(source.queueName, {
      connection: buildRedisOptions({ lazyConnect: false }),
    });
    this.queueEvents.push(events);
    watchConsumer(events);

    events.on("error", (error) => {
      eventHubLogger.error({ err: error }, 
        `QueueEvents error for ${source.queueName}:`,
      );
    });

    const handle = async (
      event: QueueEventName,
      payload: Record<string, unknown>
    ) => {
      const normalized = await this.normalizeEvent(
        source.category,
        source.queueName,
        event,
        payload
      );
      if (normalized) {
        this.emit("event", normalized);
      }
    };

    events.on("waiting", (payload) => void handle("waiting", payload));
    events.on("active", (payload) => void handle("active", payload));
    events.on("completed", (payload) => void handle("completed", payload));
    events.on("failed", (payload) => void handle("failed", payload));
    events.on("stalled", (payload) => void handle("stalled", payload));

    await events.waitUntilReady();
  }

  private async closeAll(): Promise<void> {
    if (this.closing) {
      return;
    }
    this.closing = true;

    await this.closeQueueEvents();
  }

  /**
   * Close all QueueEvents connections without setting the `closing` flag.
   * Used by both `closeAll()` (permanent shutdown) and `refresh()` (re-initialization).
   */
  private async closeQueueEvents(): Promise<void> {
    const toClose = [...this.queueEvents];
    this.queueEvents = [];

    await Promise.all(
      toClose.map(async (events) => {
        try {
          await events.close();
        } catch (error) {
          eventHubLogger.error({ err: error }, 
            "Failed to close QueueEvents:",
          );
        }
      })
    );
  }

  /**
   * Refresh the event hub to pick up newly added or removed locations.
   * Closes existing QueueEvents and re-initializes from fresh getQueues() data.
   * Called after admin location CRUD operations.
   */
  async refresh(): Promise<void> {
    const previous = this.refreshPromise;
    const generation = ++this.refreshGeneration;
    const refresh = (async () => {
      await previous?.catch(() => undefined);
      await this.readyPromise?.catch(() => undefined);
      await this.refreshSources();
    })();
    this.refreshPromise = refresh;
    try {
      await refresh;
    } finally {
      if (this.refreshGeneration === generation) this.refreshPromise = null;
    }
  }

  private async refreshSources(): Promise<void> {
    // Nothing listens right now: the next ready() builds sources from fresh queue maps.
    if (this.closing || !this.readyPromise) return;

    eventHubLogger.info({}, "Refreshing queue event sources for updated locations");

    // One promise covers close and rebuild, assigned before any await: a subscriber arriving meanwhile joins it
    // through start() instead of creating a second set of sources.
    this.readyPromise = (async () => {
      await this.closeQueueEvents();
      // Stale entries won't match the new queue layout
      this.runMetaCache.clear();
      this.initialized = false;
      await this.initialize();
    })().catch((error) => {
      eventHubLogger.error({ err: error }, "Failed to refresh queue event sources");
      this.readyPromise = null; // Let the next ready() retry
      this.initialized = false;
      throw error;
    });

    await this.readyPromise;
  }

  private async normalizeEvent(
    category: QueueCategory,
    queueName: string,
    event: QueueEventName,
    payload: Record<string, unknown>
  ): Promise<NormalizedQueueEvent | null> {
    const queueJobIdRaw = payload?.jobId;
    if (!queueJobIdRaw) {
      return null;
    }

    const queueJobId = String(queueJobIdRaw);
    let entityId: string | undefined;
    let trigger: string | undefined;

    const cached = this.runMetaCache.get(queueJobId);
    if (cached) {
      entityId = cached.entityId;
      trigger = cached.trigger;
    } else {
      try {
        // Check if this is a composite monitor ID (uuid:group:location)
        // Format: monitorId:executionGroupId:location
        const isCompositeMonitorId = category === 'monitor' && queueJobId.includes(':');
        
        if (isCompositeMonitorId) {
          const parts = queueJobId.split(':');
          // First part is monitorId (UUID)
          const monitorId = parts[0];
          
          if (UUID_REGEX.test(monitorId)) {
            entityId = monitorId;
            trigger = 'schedule'; // Default trigger for monitors
            this.runMetaCache.set(queueJobId, { entityId, trigger });
          } else {
            // Log warning for invalid composite ID format
            eventHubLogger.warn(
              { queueJobId, monitorId, category },
              'Invalid monitor composite ID format - monitorId is not a valid UUID'
            );
            // Cache to avoid repeated warnings
            this.runMetaCache.set(queueJobId, { entityId: undefined, trigger: undefined });
          }
        } 
        // Only query runs table if queueJobId is a valid UUID
        else {
          if (UUID_REGEX.test(queueJobId)) {
            const run = await db.query.runs.findFirst({
              where: and(eq(runs.id, queueJobId), liveRunOfLiveJob(runs.jobId)),
            });

            if (run) {
              trigger = run.trigger ?? undefined;

              // Determine entityId based on run type
              if (run.jobId) {
                // This is a job run - use the jobId
                entityId = run.jobId;
              } else if (
                typeof run.metadata === "object" &&
                run.metadata !== null &&
                "testId" in run.metadata &&
                typeof (run.metadata as Record<string, unknown>).testId === "string"
              ) {
                // Test with testId in metadata
                entityId = (run.metadata as Record<string, unknown>).testId as string;
              } else if (category === "test") {
                // For single test executions, the runId IS the testId
                entityId = queueJobId;
              }

              this.runMetaCache.set(queueJobId, { entityId, trigger });
            }
          }
        }
      } catch (error) {
        eventHubLogger.warn({ err: error },
          `Failed to load run metadata for ${queueJobId}`);
      }
    }

    while (this.runMetaCache.size > 5000) {
      const oldest = this.runMetaCache.keys().next().value;
      if (oldest === undefined) break;
      this.runMetaCache.delete(oldest);
    }

    let status: NormalizedQueueEvent["status"];

    switch (event) {
      case "waiting":
      case "active":
        status = "running";
        break;
      case "completed":
        // IMPORTANT: Only mark as "passed" if explicitly successful
        // Default to "failed" for safety - failed tests should never be treated as passed

        // Log the actual payload for debugging
        const returnValue = payload?.returnvalue;
        const hasSuccessField =
          returnValue !== null &&
          typeof returnValue === "object" &&
          "success" in returnValue;

        // OPTIMIZED: Removed debug logging to reduce log pollution
        // Only log errors from queue-event-hub

        // Check if this is a cancellation (error field contains cancellation message)
        // Note: Cancellations are now treated as "error" status, not a separate status
        const errorField = returnValue !== null && typeof returnValue === "object" && "error" in returnValue
          ? (returnValue as { error?: string }).error
          : undefined;
        const isCancellation = errorField && (
          errorField.toLowerCase().includes("cancellation") ||
          errorField.toLowerCase().includes("cancelled")
        );

        if (errorField?.startsWith("BILLING_BLOCKED:")) {
          status = "blocked";
        } else if (isCancellation) {
          // Cancellations are treated as errors (infrastructure-level failures)
          status = "error";
        } else if (hasSuccessField) {
          // Direct success field - use it
          status = (returnValue as { success?: unknown }).success === true ? "passed" : "failed";
        } else if (category === "monitor" && Array.isArray(returnValue) && returnValue.length > 0) {
          // Monitor results are arrays - check if ALL results succeeded
          const allSucceeded = returnValue.every((result) => {
            if (typeof result === "object" && result !== null) {
              // Check for explicit success field
              if ("success" in result) {
                return result.success === true;
              }
              // Check for error field (indicates failure)
              if ("error" in result && result.error) {
                return false;
              }
              // Check for status field
              if ("status" in result) {
                return result.status === "passed" || result.status === "success";
              }
            }
            // If we can't determine, assume success (backward compatibility)
            return true;
          });
          status = allSucceeded ? "passed" : "failed";
        } else if (Array.isArray(returnValue) && returnValue.length > 0) {
          // Non-monitor arrays - default to failed for safety
          status = "failed";
        } else {
          status = "failed"; // Default to failed if no clear success indication
        }

        // OPTIMIZED: Removed info logging to reduce log pollution
        break;
      case "failed":
        status = "failed";
        break;
      case "stalled":
        // Stalled jobs are automatically retried by BullMQ (up to maxStalledCount).
        // Mapping to 'error' causes UI flicker since the job transitions back to 'active'.
        // Keep status as 'running' to reflect the actual lifecycle.
        status = "running";
        break;
      default:
        status = "running";
        break;
    }

    return {
      category,
      queue: queueName,
      event,
      status,
      queueJobId,
      entityId,
      trigger,
      timestamp: new Date().toISOString(),
      returnValue: payload?.returnvalue,
      failedReason: (payload?.failedReason ?? payload?.reason) as string | undefined,
    };
  }

  async ready(): Promise<void> {
    await this.start();
    // A caller that aborts between ready() and subscribe() never unsubscribes: close the sources if nobody subscribed.
    setTimeout(() => {
      if (this.listenerCount("event") === 0) {
        void this.stopIfIdle().catch((error) => eventHubLogger.error({ err: error }, "Failed to stop idle queue events"));
      }
    }, READY_IDLE_GRACE_MS).unref();
  }

  subscribe(listener: (event: NormalizedQueueEvent) => void): () => void {
    this.on("event", listener);
    // An idle stop may have closed the sources between the caller's ready() and this subscribe.
    if (!this.readyPromise && !this.closing) void this.start().catch(() => undefined);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.off("event", listener);
      if (this.listenerCount("event") === 0) {
        void this.stopIfIdle().catch((error) => eventHubLogger.error({ err: error }, "Failed to stop idle queue events"));
      }
    };
  }
}

declare global {
  var __SUPER_CHECK_QUEUE_EVENT_HUB__: QueueEventHub | undefined;
}

export function getQueueEventHub(): QueueEventHub {
  if (!globalThis.__SUPER_CHECK_QUEUE_EVENT_HUB__) {
    globalThis.__SUPER_CHECK_QUEUE_EVENT_HUB__ = new QueueEventHub();
  }
  return globalThis.__SUPER_CHECK_QUEUE_EVENT_HUB__;
}

/**
 * Refresh the queue event hub to pick up newly added or removed locations.
 * Call after location CRUD operations alongside invalidateQueueMaps().
 * No-op if the hub hasn't been created yet.
 */
export async function invalidateQueueEventHub(): Promise<void> {
  if (globalThis.__SUPER_CHECK_QUEUE_EVENT_HUB__) {
    await globalThis.__SUPER_CHECK_QUEUE_EVENT_HUB__.refresh();
  }
}
