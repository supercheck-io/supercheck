import {
  and,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { db } from "@/utils/db";
import {
  incidents,
  incidentUpdates,
  statusPages,
  statusPageSubscribers,
  statusPageNotificationEvents as events,
  statusPageNotificationDeliveries as deliveries,
} from "@/db/schema";
import { resolveSubscribers } from "./resolve-subscribers";
import { sendIncidentNotifications } from "./send-incident-notifications";
import { sendWebhookNotifications } from "./send-webhook-notifications";
import { sendSlackNotifications } from "./send-slack-notifications";
import type { Queue } from "bullmq";

const EVENT_BATCH_SIZE = 25;
const MAX_EVENTS_PER_TICK = 500;
// Topped up every tick: enough to keep sending, few enough that a new incident's first notices do not wait for thousands of another page's subscribers.
export const MAX_QUEUED_DELIVERIES = 500;
export const DEFAULT_DELIVERY_RETENTION_DAYS = 30;
const RETENTION_INTERVAL_MS = 60 * 60 * 1000;
// While a row is queued its job holds the row; do not enqueue it again until
// this lease lapses. The BullMQ job id is the delivery id, so a re-add after a
// lost worker is idempotent.
const ENQUEUE_LEASE_MS = 5 * 60 * 1000;
// Six attempts with a 60 s exponential base retry for about 31 minutes (60+120+240+480+960 s), so a subscriber
// endpoint that is down briefly still gets the notification. The row's own attempts counter uses the same limit.
// Side effect: a later update for the same incident is not enqueued while an earlier delivery to that subscriber is
// still pending (subscriber_turn in the enqueue query keeps updates in order), so a failing endpoint delays them by up to that window.
export const MAX_DELIVERY_ATTEMPTS = 6;
export const DELIVERY_BACKOFF_BASE_MS = 60_000;
const RETENTION_DELETE_BATCH = 1000;
const MAX_RETENTION_BATCHES = 50;
const TERMINAL_DELIVERY_STATUSES = ["delivered", "failed", "skipped"] as const;
let lastRetentionRunAt = 0;

export async function enqueuePendingDeliveries(queue: Queue) {
  // Expand every pending event before queueing deliveries. The per-tick cap
  // keeps a large backlog from monopolising the scheduler tick.
  let expanded = 0;
  while (expanded < MAX_EVENTS_PER_TICK) {
    const batch = await expandPendingEvents(
      Math.min(EVENT_BATCH_SIZE, MAX_EVENTS_PER_TICK - expanded),
    );
    if (batch === 0) break;
    expanded += batch;
  }
  await db
    .update(deliveries)
    .set({
      status: "failed",
      lastError: "Delivery attempt interrupted; retry limit reached.",
      leasedUntil: null,
      enqueuedAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(deliveries.status, "pending"),
        sql`${deliveries.attempts} >= ${MAX_DELIVERY_ATTEMPTS}`,
        or(
          isNull(deliveries.leasedUntil),
          lte(deliveries.leasedUntil, new Date()),
        ),
      ),
    );

  const counts = await queue.getJobCounts("waiting", "prioritized");
  const room = MAX_QUEUED_DELIVERIES - (counts.waiting ?? 0) - (counts.prioritized ?? 0);
  const pending = room > 0 ? await findPendableDeliveries(room) : [];
  for (const delivery of pending) {
    const previous = await queue.getJob(delivery.id);
    if (previous) {
      const state = await previous.getState();
      if (state === "completed" || state === "failed")
        await previous.remove();
    }
    // Any priority puts deliveries behind the scheduler tick, which has none. They all share one, so they stay in order.
    await queue.add("deliver", { deliveryId: delivery.id }, { jobId: delivery.id, priority: 1, attempts: MAX_DELIVERY_ATTEMPTS, backoff: { type: "exponential", delay: DELIVERY_BACKOFF_BASE_MS }, removeOnComplete: { age: 86400, count: 1000 }, removeOnFail: { age: 604800, count: 1000 } });
  }
  if (pending.length) {
    await db
      .update(deliveries)
      .set({ enqueuedAt: new Date() })
      .where(inArray(deliveries.id, pending.map((delivery) => delivery.id)));
  }
  // Completed unsubscribe grace periods have no remaining delivery entitlement.
  await db
    .delete(statusPageSubscribers)
    .where(lt(statusPageSubscribers.purgeAt, new Date()));
  // The scheduler ticks every 10 seconds; retention only needs an hourly pass.
  if (Date.now() - lastRetentionRunAt >= RETENTION_INTERVAL_MS) {
    lastRetentionRunAt = Date.now();
    await deleteExpiredDeliveries(DEFAULT_DELIVERY_RETENTION_DAYS);
  }
}

async function expandPendingEvents(limit: number): Promise<number> {
  let expanded = 0;
  await db.transaction(async (tx) => {
    const lock = await tx.execute(sql`select pg_try_advisory_xact_lock(73194723) as acquired`);
    if (!lock[0]?.acquired) return;
    const pending = await tx
      .select()
      .from(events)
      .where(isNull(events.expandedAt))
      .orderBy(events.createdAt)
      .limit(limit)
      .for("update", { skipLocked: true });
    for (const event of pending) {
      const incident = await tx.query.incidents.findFirst({
        where: eq(incidents.id, event.incidentId),
      });
      if (incident) {
        const page = await tx.query.statusPages.findFirst({
          where: eq(statusPages.id, incident.statusPageId),
        });
        if (page?.status === "published") {
          for (const mode of ["email", "webhook", "slack"] as const) {
            if (
              !(mode === "email"
                ? page.allowEmailSubscribers
                : mode === "webhook"
                  ? page.allowWebhookSubscribers
                  : page.allowSlackSubscribers)
            )
              continue;
            const recipients = await resolveSubscribers(
              page.id,
              incident.id,
              mode,
            );
            for (let offset = 0; offset < recipients.length; offset += 500)
              await tx
                .insert(deliveries)
                .values(
                  recipients.slice(offset, offset + 500).map((recipient) => ({
                    eventId: event.id,
                    subscriberId: recipient.id,
                    mode,
                  })),
                )
                .onConflictDoNothing();
          }
        }
      }
      // Orphaned events are marked too, otherwise a deleted incident would
      // block every later event in the batch forever.
      await tx
        .update(events)
        .set({ expandedAt: new Date() })
        .where(eq(events.id, event.id));
      expanded++;
    }
  });
  return expanded;
}

/**
 * The next deliveries to queue. Incidents take turns: the first unsent one of each comes before the second of any, so a
 * page with thousands of subscribers does not hold up the others. Subscribers get the updates of an incident in order.
 */
async function findPendableDeliveries(limit: number): Promise<{ id: string }[]> {
  const now = new Date().toISOString();
  const queuedBefore = new Date(Date.now() - ENQUEUE_LEASE_MS).toISOString();
  // Pending rows are read once. Joining them to themselves is quadratic when the planner expects none, which is normal
  // just after an incident was expanded, because its statistics are still from before.
  return db.execute<{ id: string }>(sql`
    with pending as materialized (
      select delivery.id, delivery.attempts, delivery.leased_until, delivery.enqueued_at,
        event.id as event_id, event.incident_id, event.created_at as event_created_at,
        row_number() over (partition by event.incident_id order by delivery.id) as position,
        row_number() over (partition by event.incident_id, delivery.subscriber_id order by event.created_at, event.id) as subscriber_turn
      from ${deliveries} delivery
      join ${events} event on event.id = delivery.event_id
      where delivery.status = 'pending'
    )
    select pending.id from pending
    where pending.subscriber_turn = 1
      and pending.attempts < ${MAX_DELIVERY_ATTEMPTS}
      and (pending.leased_until is null or pending.leased_until <= ${now}::timestamptz)
      and (pending.enqueued_at is null or pending.enqueued_at < ${queuedBefore}::timestamptz)
      and not exists (
        select 1 from ${events} earlier_event
        where earlier_event.incident_id = pending.incident_id
          and earlier_event.expanded_at is null
          and (earlier_event.created_at, earlier_event.id) < (pending.event_created_at, pending.event_id)
      )
    order by pending.position, pending.id
    limit ${limit}
  `);
}

export async function deleteExpiredDeliveries(
  retentionDays = DEFAULT_DELIVERY_RETENTION_DAYS,
  now = new Date(),
): Promise<void> {
  const cutoff = new Date(now.getTime() - retentionDays * 86400000);
  const expired = and(
    inArray(deliveries.status, [...TERMINAL_DELIVERY_STATUSES]),
    or(isNull(deliveries.updatedAt), lt(deliveries.updatedAt, cutoff)),
  );
  // Bounded batches keep one hourly pass short; a larger backlog drains over the next passes.
  for (let batch = 0; batch < MAX_RETENTION_BATCHES; batch++) {
    const deleted = await db
      .delete(deliveries)
      .where(
        inArray(
          deliveries.id,
          db.select({ id: deliveries.id }).from(deliveries).where(expired).limit(RETENTION_DELETE_BATCH),
        ),
      )
      .returning({ id: deliveries.id });
    if (deleted.length < RETENTION_DELETE_BATCH) break;
  }
}

/**
 * A settle write only applies while this worker still holds the lease it
 * took: re-leasing increments attempts, so a slow send that outlives its lease
 * cannot overwrite the state written by the worker that took over.
 */
function heldLease(delivery: { id: string; attempts: number }) {
  return and(
    eq(deliveries.id, delivery.id),
    // On the final attempt the lease-expiry sweep may already have marked the
    // row failed while this send was still running; the real outcome wins.
    delivery.attempts >= MAX_DELIVERY_ATTEMPTS
      ? inArray(deliveries.status, ["pending", "failed"])
      : eq(deliveries.status, "pending"),
    eq(deliveries.attempts, delivery.attempts),
  );
}

export async function processDelivery(deliveryId: string) {
  const [delivery] = await db
    .update(deliveries)
    .set({
      attempts: sql`${deliveries.attempts} + 1`,
      leasedUntil: new Date(Date.now() + 120000),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(deliveries.id, deliveryId),
        eq(deliveries.status, "pending"),
        lt(deliveries.attempts, MAX_DELIVERY_ATTEMPTS),
        or(
          isNull(deliveries.leasedUntil),
          lte(deliveries.leasedUntil, new Date()),
        ),
      ),
    )
    .returning();
  if (!delivery) return;
  try {
    const event = await db.query.statusPageNotificationEvents.findFirst({
      where: eq(events.id, delivery.eventId),
    });
    const incident = event
      ? await db.query.incidents.findFirst({
          where: eq(incidents.id, event.incidentId),
        })
      : undefined;
    const update = event
      ? await db.query.incidentUpdates.findFirst({
          where: eq(incidentUpdates.id, event.updateId),
        })
      : undefined;
    if (!event || !incident || !update) {
      // The source rows were removed after enqueue; retrying cannot succeed,
      // so settle the delivery instead of leaving it pending until the
      // lease-expiry sweep marks it failed as "interrupted".
      await db
        .update(deliveries)
        .set({
          status: "skipped",
          lastError: "Notification source no longer exists.",
          leasedUntil: null,
          enqueuedAt: null,
          updatedAt: new Date(),
        })
        .where(heldLease(delivery));
      return;
    }

    const result =
      delivery.mode === "email"
        ? await sendIncidentNotifications(
            incident.id,
            incident.statusPageId,
            update,
            delivery.subscriberId,
          )
        : delivery.mode === "webhook"
          ? await sendWebhookNotifications(
              incident.id,
              incident.statusPageId,
              update,
              delivery.subscriberId,
              event.isCreation,
              delivery.attempts >= MAX_DELIVERY_ATTEMPTS,
            )
          : await sendSlackNotifications(
              incident.id,
              incident.statusPageId,
              update,
              delivery.subscriberId,
              event.isCreation,
              delivery.attempts >= MAX_DELIVERY_ATTEMPTS,
            );
    if (!result.success) throw new Error(result.message);
    await db
      .update(deliveries)
      .set({
        status: result.sentCount === 0 ? "skipped" : "delivered",
        lastError: null,
        leasedUntil: null,
        enqueuedAt: null,
        updatedAt: new Date(),
      })
      .where(heldLease(delivery));
  } catch (error) {
    await db
      .update(deliveries)
      .set({
        status: delivery.attempts >= MAX_DELIVERY_ATTEMPTS ? "failed" : "pending",
        leasedUntil: null,
        enqueuedAt: null,
        lastError:
          error instanceof Error
            ? error.message.slice(0, 1000)
            : "Delivery failed",
        updatedAt: new Date(),
      })
      .where(heldLease(delivery));
    throw error;
  }
}
