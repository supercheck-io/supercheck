import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DbService } from '../db/db.service';
import * as schema from '../db/schema';
import {
  isSreEnabled,
  type SreAlertTriageQueueService,
  type SreSourceFailure,
  type SreSourceRecovery,
} from '../monitor/services/sre-alert-triage-queue.service';

/** Waits between in-place retries of a write. */
export const SIGNAL_WRITE_DELAYS_MS = [250, 1_000];
const UNDEFINED_TABLE = '42P01';

/**
 * Stands in for the triage queue in the control plane, which has no queue access by design: each failure and
 * recovery is written to `monitor_incident_signals`, and the app's incident sweep queues it. The table keeps signals
 * through an app or Redis outage, and a redelivered cycle writes nothing new.
 */
@Injectable()
export class IncidentSignalOutboxService implements Pick<
  SreAlertTriageQueueService,
  'enqueueAlertHistoryRows' | 'enqueueSourceFailure' | 'enqueueSourceRecovery'
> {
  private readonly logger = new Logger(IncidentSignalOutboxService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly dbService: DbService,
  ) {}

  /** Alert rows are durable themselves: the incident sweep picks up the ones without an incident. */
  enqueueAlertHistoryRows(): Promise<void> {
    return Promise.resolve();
  }

  enqueueSourceFailure(failure: SreSourceFailure): Promise<boolean> {
    return this.write({
      monitorId: failure.sourceId,
      kind: 'failure',
      message: failure.message,
      observedAt: new Date(failure.firedAt),
    });
  }

  enqueueSourceRecovery(recovery: SreSourceRecovery): Promise<boolean> {
    return this.write({
      monitorId: recovery.sourceId,
      kind: 'recovery',
      observedAt: new Date(recovery.recoveredAt),
    });
  }

  /** False only when the write kept failing: a failure is then retried with its cycle. */
  private async write(
    signal: typeof schema.monitorIncidentSignals.$inferInsert,
  ): Promise<boolean> {
    if (!isSreEnabled(this.configService)) return true; // incidents are off: nothing to record
    for (let attempt = 0; ; attempt++) {
      try {
        await this.dbService.db
          .insert(schema.monitorIncidentSignals)
          .values(signal)
          .onConflictDoNothing();
        return true;
      } catch (error) {
        const { code, cause } = error as {
          code?: string;
          cause?: { code?: string };
        };
        if ((code ?? cause?.code) === UNDEFINED_TABLE) {
          // This worker runs ahead of the app that creates the table. The sweep still opens and resolves
          // incidents from the alert counters, so report the signal as handled, as before the table existed.
          this.logger.warn(
            'monitor_incident_signals does not exist yet; relying on the incident sweep until the app is updated',
          );
          return true;
        }
        const delay = SIGNAL_WRITE_DELAYS_MS[attempt];
        if (delay === undefined) {
          this.logger.error(
            `Failed to record a ${signal.kind} signal for monitor ${signal.monitorId}`,
            error,
          );
          return false;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
}
