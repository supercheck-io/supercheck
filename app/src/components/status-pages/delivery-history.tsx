"use client";

import { useCallback, useEffect, useState } from "react";
import {
  getStatusPageDeliveries,
  retryStatusPageDelivery,
} from "@/actions/status-page-deliveries";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { InfoHint, InfoHintList } from "./info-hint";
import { toast } from "sonner";
import { unreachable } from "@/lib/unreachable-action";

const PENDING_POLL_MS = 5_000;

type Delivery = Awaited<
  ReturnType<typeof getStatusPageDeliveries>
>["deliveries"][number];

export function DeliveryHistory({ statusPageId }: { statusPageId: string }) {
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    const result = await getStatusPageDeliveries(statusPageId).catch(unreachable);
    if (result.success) {
      setDeliveries(result.deliveries);
      setError(null);
    } else setError(result.message);
  }, [statusPageId]);
  useEffect(() => {
    void load();
  }, [load]);
  // A pending delivery (new, or just retried) is sent by the worker later; reload until it settles.
  const hasPending = deliveries.some((delivery) => delivery.status === "pending");
  useEffect(() => {
    if (!hasPending) return;
    const id = window.setInterval(() => void load(), PENDING_POLL_MS);
    return () => window.clearInterval(id);
  }, [hasPending, load]);
  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <h3 className="text-base font-semibold">Notification deliveries</h3>
          <InfoHint label="About notification deliveries" title="Notification deliveries">
            <InfoHintList>
              <li>Shows the latest 100 deliveries.</li>
              <li>Retrying a failed delivery sends the original public update.</li>
              <li>A recipient may receive a duplicate after an interrupted request.</li>
            </InfoHintList>
          </InfoHint>
        </div>
      </div>
      {error && deliveries.length === 0 ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : deliveries.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No notifications have been delivered yet.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Incident</TableHead>
                <TableHead>Channel</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Attempts</TableHead>
                <TableHead>Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {deliveries.map((delivery) => (
                <TableRow key={delivery.id}>
                  <TableCell>{delivery.incidentName}</TableCell>
                  <TableCell>{delivery.mode}</TableCell>
                  <TableCell>
                    <span>{delivery.status}</span>
                    {delivery.lastError && (
                      <p className="max-w-sm break-words text-xs text-muted-foreground">
                        {delivery.lastError}
                      </p>
                    )}
                  </TableCell>
                  <TableCell>{delivery.attempts}</TableCell>
                  <TableCell>
                    {delivery.status === "failed" && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy !== null}
                        onClick={async () => {
                          setBusy(delivery.id);
                          try {
                            const result = await retryStatusPageDelivery(
                              statusPageId,
                              delivery.id,
                            ).catch(unreachable);
                            if (result.success) {
                              toast.success(result.message);
                              await load();
                            } else toast.error(result.message);
                          } finally {
                            setBusy(null);
                          }
                        }}
                      >
                        {busy === delivery.id ? "Queuing…" : "Retry"}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {/* Kept visible beside Retry so nobody retries without seeing it. */}
      {deliveries.some((delivery) => delivery.status === "failed") && (
        <p className="text-xs text-muted-foreground" data-testid="retry-duplicate-note">
          Retrying sends the original public update. A recipient may receive a duplicate after an interrupted request.
        </p>
      )}
    </section>
  );
}
