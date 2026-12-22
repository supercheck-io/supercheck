"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TableBadge, type TableBadgeTone } from "@/components/ui/table-badge";
import { REPLACED_ACTION_OUTCOME } from "@/lib/sre/chat-action-ids";
import type { CopilotActionView } from "@/lib/sre/copilot-actions";

const BADGE: Record<CopilotActionView["status"], { tone: TableBadgeTone; label: string }> = {
  pending: { tone: "warning", label: "Needs your confirmation" },
  executing: { tone: "info", label: "Running" },
  succeeded: { tone: "success", label: "Done" },
  failed: { tone: "danger", label: "Failed" },
  cancelled: { tone: "slate", label: "Cancelled" },
  expired: { tone: "slate", label: "Expired" },
  unknown: { tone: "warning", label: "Unknown" },
};

/**
 * Checks after a regeneration cancelled the proposal. The server gives it back moments after a Stop, or once a
 * regeneration in another tab ends empty, which can take its whole 60 s time limit.
 */
const REPLACED_CHECKS_MS = [2000, 4000, 8000, 16_000, 16_000, 20_000];

async function request(id: string, init?: RequestInit): Promise<{ action?: CopilotActionView; error?: string }> {
  try {
    const response = await fetch(`/api/sre/chat/actions/${id}`, { cache: "no-store", ...init });
    const body = (await response.json().catch(() => ({}))) as { action?: CopilotActionView; error?: string };
    return response.ok ? body : { error: body.error ?? "The action could not be loaded." };
  } catch {
    return { error: "Could not reach Supercheck. Check your connection and try again." };
  }
}

/** A change Copilot proposed. Nothing runs until the user confirms it here; the card always shows the stored status. */
export function CopilotActionCard({ id }: { id: string }) {
  const [action, setAction] = useState<CopilotActionView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"confirm" | "cancel" | null>(null);

  useEffect(() => {
    let active = true;
    void request(id).then((result) => {
      if (!active) return;
      if (result.action) setAction(result.action);
      else setError(result.error ?? null);
    });
    return () => {
      active = false;
    };
  }, [id]);

  // A waiting card turns expired on time, one caught running (after a reload) checks back until it settles, and one a
  // regeneration cancelled checks a few times whether it was given back.
  const status = action?.status;
  const expiresAt = action?.expiresAt;
  const replaced = status === "cancelled" && action?.outcome === REPLACED_ACTION_OUTCOME;
  const replacedChecks = useRef(0);
  useEffect(() => {
    if (status !== "pending" && status !== "executing" && !(replaced && replacedChecks.current < REPLACED_CHECKS_MS.length)) return;
    const delay = replaced ? REPLACED_CHECKS_MS[replacedChecks.current] : status === "executing" ? 3000 : Math.max(0, Date.parse(expiresAt ?? "") - Date.now()) + 500;
    const timer = window.setTimeout(() => {
      if (replaced) replacedChecks.current += 1;
      void request(id).then((result) => {
        if (result.action) setAction(result.action);
      });
    }, delay);
    return () => window.clearTimeout(timer);
    // `action` is a new object after every poll, so an action still running schedules the next check.
  }, [id, status, replaced, expiresAt, action]);

  async function decide(decision: "confirm" | "cancel") {
    setBusy(decision);
    setError(null);
    const result = await request(id, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision }),
    });
    // A conflict (already decided elsewhere, or expired) still reloads the stored status.
    const latest = result.action ? result : await request(id);
    if (latest.action) setAction(latest.action);
    if (result.error) setError(result.error);
    setBusy(null);
  }

  if (!action) {
    return (
      <div className="my-3 rounded-lg border px-3 py-2.5 text-xs text-muted-foreground" role="status">
        {error ?? (
          <span className="inline-flex items-center gap-2">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> Loading the proposed action…
          </span>
        )}
      </div>
    );
  }

  const badge = BADGE[action.status];
  const pending = action.status === "pending";
  return (
    <section className="my-3 rounded-lg border bg-muted/20 px-4 py-3" aria-label={`Proposed action: ${action.preview.title}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 className="min-w-0 text-sm font-medium text-foreground">{action.preview.title}</h3>
        <TableBadge tone={badge.tone} compact>{badge.label}</TableBadge>
      </div>
      {/* What it will do, while it waits; afterwards only the outcome, since the proposal's details may be stale. */}
      {pending ? (
        <ul className="mt-1.5 space-y-0.5 text-xs text-muted-foreground">
          {action.preview.effects.map((effect) => (
            <li key={effect} className="break-words">{effect}</li>
          ))}
        </ul>
      ) : null}
      {action.outcome && !pending ? <p className="mt-1.5 text-xs text-muted-foreground" role="status">{action.outcome}</p> : null}
      {error ? <p className="mt-2 text-xs text-destructive" role="alert">{error}</p> : null}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {action.preview.href && action.status === "succeeded" ? (
          <Button asChild variant="outline" size="sm">
            <Link href={action.preview.href}>Open</Link>
          </Button>
        ) : null}
        {pending ? (
          <>
            <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => void decide("cancel")}>
              {busy === "cancel" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
              Cancel
            </Button>
            <Button type="button" size="sm" disabled={busy !== null} onClick={() => void decide("confirm")}>
              {busy === "confirm" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
              {action.preview.confirmLabel}
            </Button>
          </>
        ) : null}
      </div>
    </section>
  );
}
