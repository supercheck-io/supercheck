import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DbModule } from '../db/db.module';
import { NotificationModule } from '../notification/notification.module';
import { MonitorAlertService } from '../monitor/services/monitor-alert.service';
import { SreAlertTriageQueueService } from '../monitor/services/sre-alert-triage-queue.service';

/**
 * Control-plane module for monitor cycle closure.
 *
 * Deliberately NOT built on AppModule, ExecutionModule or MonitorModule.forRoot():
 * those start execution consumers, cleanup timers and regional queue workers.
 * Dependencies are limited to config, the database pool, notification delivery,
 * the alert service and a triage queue stand-in that never connects.
 */
/**
 * The control plane has no queue access by design, so it never enqueues incident signals. The app's incident
 * sweep opens incidents from the alert counters this process commits and resolves them on recovery.
 */
export const controlPlaneSreTriageQueue: Pick<
  SreAlertTriageQueueService,
  'enqueueAlertHistoryRows' | 'enqueueSourceFailure' | 'enqueueSourceRecovery'
> = {
  enqueueAlertHistoryRows: () => Promise.resolve(),
  enqueueSourceFailure: () => Promise.resolve(true),
  enqueueSourceRecovery: () => Promise.resolve(true),
};

@Module({
  imports: [ConfigModule, DbModule, NotificationModule],
  providers: [
    MonitorAlertService,
    {
      provide: SreAlertTriageQueueService,
      useValue: controlPlaneSreTriageQueue,
    },
  ],
  exports: [MonitorAlertService],
})
export class MonitorControlModule {}
