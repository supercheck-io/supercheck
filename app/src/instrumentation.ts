/**
 * Next.js Instrumentation
 *
 * This file runs once when the Next.js server starts.
 * ALL background services should be initialized here, NOT in React components.
 *
 * @see https://nextjs.org/docs/app/building-your-application/optimizing/instrumentation
 */

export async function register() {
  // Only run on server-side
  // Internal: NEXT_RUNTIME is set by Next.js itself.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // Cloud-only error monitoring. The gate does not import the SDK, so disabled
    // and self-hosted deployments never load @sentry/*.
    try {
      const { getSentryDsn } = await import('@/lib/sentry-gate');
      if (getSentryDsn()) {
        const { initSentry, flushOnSigterm } = await import('@/lib/sentry');
        if (initSentry()) flushOnSigterm();
      }
    } catch (error) {
      console.error('[Instrumentation] Sentry init failed:', error);
    }
    console.log('[Instrumentation] Starting - Loading background services...');

    const { initializeMcpOAuthCleanup } = await import('@/lib/mcp/cleanup');
    initializeMcpOAuthCleanup();

    // Validate Polar configuration early in cloud mode
    try {
      console.log('[Instrumentation] Validating Polar configuration...');
      const { validatePolarConfig } = await import('@/lib/feature-flags');
      validatePolarConfig();
      console.log('[Instrumentation] ✅ Polar configuration validated');
    } catch (error) {
      // validatePolarConfig() is a no-op in self-hosted mode. Any error here is
      // therefore a cloud billing misconfiguration and must keep the pod from
      // becoming ready with partial subscription enforcement.
      console.error('[Instrumentation] ❌ CRITICAL: Polar configuration error:', error);
      console.error('[Instrumentation] 💡 Set the required Polar variables and restart the server');
      throw error;
    }

    // Before the steps below, which wait for Redis: open incidents must escalate even when a pod boots without it.
    try {
      const { startIncidentReminders } = await import('@/lib/sre/incident-renotify');
      startIncidentReminders();
    } catch (error) {
      console.error('[Instrumentation] Failed to start incident reminders and escalation:', error);
    }

    try {
      const { startOnCallTimer } = await import('@/lib/on-call/engine');
      startOnCallTimer();
    } catch (error) {
      console.error('[Instrumentation] Failed to start on-call paging:', error);
    }

    // Initialize job schedulers (MOVED from SchedulerInitializer component)
    try {
      console.log('[Instrumentation] Initializing job schedulers...');
      const { initializeJobSchedulers, startJobScheduleRepair } = await import('@/lib/job-scheduler');
      startJobScheduleRepair();
      const jobResult = await initializeJobSchedulers();
      if (jobResult.success) {
        console.log(`[Instrumentation] ✅ Job scheduler initialized (${jobResult.initialized} scheduled)`);
        if (jobResult.failed && jobResult.failed > 0) {
          console.warn(`[Instrumentation] ⚠️ ${jobResult.failed} job(s) failed to initialize`);
        }
      } else {
        console.error('[Instrumentation] ❌ Job scheduler initialization failed', jobResult.error);
      }
    } catch (error) {
      console.error('[Instrumentation] ❌ Failed to initialize job schedulers:', error);
    }

    // Initialize data lifecycle service
    try {
      console.log('[Instrumentation] Loading data lifecycle service...');
      const { initializeDataLifecycleService } = await import('@/lib/job-scheduler');
      const lifecycleService = await initializeDataLifecycleService();
      if (lifecycleService) {
        // Use lightweight method that doesn't query database to avoid ECONNRESET during startup
        const strategiesCount = lifecycleService.getEnabledStrategiesCount();
        console.log(`[Instrumentation] ✅ Data lifecycle service initialized (${strategiesCount} strategies enabled)`);
      } else {
        console.warn('[Instrumentation] ⚠️ Data lifecycle service failed to initialize');
      }
    } catch (error) {
      console.error('[Instrumentation] ❌ Failed to initialize data lifecycle service:', error);
    }

    // Background purge consumer (jobs, monitors). Claims are table-backed, so any number of pods is safe.
    try {
      const { initializeDeletionWorker } = await import('@/lib/deletion/queue');
      await initializeDeletionWorker();
    } catch (error) {
      console.error('[Instrumentation] ❌ Failed to initialize deletion worker (the lifecycle sweep keeps retrying):', error);
    }

    // Initialize Polar usage retry sync. This is runtime-portable; database
    // advisory locking keeps it safe with multiple app instances.
    try {
      console.log('[Instrumentation] Initializing usage sync scheduler...');
      const { initializeUsageSyncScheduler } = await import('@/lib/services/usage-sync-scheduler');
      initializeUsageSyncScheduler();
    } catch (error) {
      console.error('[Instrumentation] ❌ Failed to initialize usage sync scheduler:', error);
    }

    // Initialize monitor schedulers (MOVED from SchedulerInitializer component)
    try {
      console.log('[Instrumentation] Initializing monitor schedulers...');
      const { initializeMonitorSchedulers, startMonitorScheduleRepair } = await import('@/lib/monitor-scheduler');
      startMonitorScheduleRepair();
      const monitorResult = await initializeMonitorSchedulers();
      if (monitorResult.success) {
        console.log(`[Instrumentation] ✅ Monitor scheduler initialized (${monitorResult.scheduled} monitors)`);
        if (monitorResult.failed && monitorResult.failed > 0) {
          console.warn(`[Instrumentation] ⚠️ ${monitorResult.failed} monitor(s) failed to initialize`);
        }
      } else {
        console.error('[Instrumentation] ❌ Monitor scheduler initialization failed');
      }
    } catch (error) {
      console.error('[Instrumentation] ❌ Failed to initialize monitor schedulers:', error);
    }

    try {
      const { initializeStatusPageScheduler } = await import('@/lib/status-page-scheduler');
      await initializeStatusPageScheduler();
    } catch (error) {
      console.error('[Instrumentation] Failed to initialize status page scheduler:', error);
    }

    try {
      const { initializeIncidentRenotifyScheduler } = await import('@/lib/sre/incident-renotify');
      await initializeIncidentRenotifyScheduler();
    } catch (error) {
      console.error('[Instrumentation] Failed to initialize incident sweep scheduler:', error);
    }

    try {
      const { initializeMobilePush } = await import('@/lib/mobile/push-queue');
      await initializeMobilePush();
    } catch (error) {
      console.error('[Instrumentation] Failed to initialize mobile alerts:', error);
    }

    // Initialize SRE alert triage processor only when explicitly enabled.
    try {
      const { initializeSreAlertTriageProcessor } = await import('@/sre/lib/background-alert-triage-processor');
      const initialized = await initializeSreAlertTriageProcessor();
      if (initialized) {
        console.log('[Instrumentation] ✅ SRE alert triage processor initialized');
      }
    } catch (error) {
      console.error('[Instrumentation] ❌ Failed to initialize SRE alert triage processor:', error);
    }

    // Every app replica must hear location changes. Queue maps and Bull Board
    // are process-local, and the admin request reaches only one replica.
    try {
      const { ensureQueueRefreshSubscription } = await import('@/lib/queue');
      ensureQueueRefreshSubscription();
      console.log('[Instrumentation] Queue location refresh subscription scheduled');
    } catch (error) {
      console.error('[Instrumentation] ❌ Failed to subscribe to queue location refresh:', error);
    }

    console.log('[Instrumentation] ✨ Background services startup complete');
  }
}

// Forwards unhandled request errors to Sentry. Checks the gate first so the SDK
// is never loaded when disabled; the request itself is not attached.
export async function onRequestError(error: unknown) {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  try {
    const { getSentryDsn } = await import('@/lib/sentry-gate');
    if (!getSentryDsn()) return;
    const { captureRequestError } = await import('@/lib/sentry');
    captureRequestError(error);
  } catch {
    // Error reporting must never throw.
  }
}
