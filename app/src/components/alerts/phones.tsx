"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BellOff, LogOut, Smartphone } from "lucide-react";
import { toast } from "sonner";

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ListErrorState } from "@/components/shared/list-states";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { TableBadge } from "@/components/ui/table-badge";
import { useAppConfig } from "@/hooks/use-app-config";
import { formatDistanceToNow, formatTimestamp } from "@/lib/date-utils";

export interface Phone {
  id: string;
  name: string;
  platform: "ios" | "android";
  appVersion: string | null;
  pushEnabled: boolean;
  lastSeenAt: string;
  lastPushAt: string | null;
}

const PHONES_KEY = ["mobile-devices"];

function When({ value }: { value: string }) {
  const date = new Date(value);
  return <time dateTime={value} title={formatTimestamp(date)}>{formatDistanceToNow(date)}</time>;
}

/** The signed-in person's phones with the mobile app. */
export function Phones() {
  const { isMobileAppEnabled } = useAppConfig();
  const { data: phones, error, refetch } = useQuery({
    queryKey: PHONES_KEY,
    queryFn: async () => {
      const response = await fetch("/api/mobile/devices");
      if (!response.ok) throw new Error("Could not load your phones");
      return ((await response.json()) as { devices: Phone[] }).devices;
    },
    staleTime: 60_000,
    // A phone can be signed out on the phone itself, so a reload must not show a saved list.
    refetchOnMount: true,
    meta: { persist: false },
  });
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<Phone | null>(null);
  const signOut = useMutation({
    mutationFn: async (phone: Phone) => {
      const response = await fetch(`/api/mobile/devices/${phone.id}`, { method: "DELETE" });
      if (!response.ok && response.status !== 404) throw new Error("failed");
    },
    onSuccess: (_, phone) => {
      toast.success(`Signed out ${phone.name}`);
      setPending(null);
      return queryClient.invalidateQueries({ queryKey: PHONES_KEY });
    },
    onError: () => toast.error("Could not sign the phone out. Try again."),
  });

  if (!phones) return error ? <ListErrorState title="Failed to load your phones" error={error} onRetry={() => refetch()} /> : <Skeleton className="h-24 w-full" />;
  return (
    <section aria-labelledby="app-phones">
      <h2 id="app-phones" className="mb-1 text-sm font-semibold">Supercheck app</h2>
      <p className="mb-3 max-w-prose text-sm text-muted-foreground">
        {phones.length ? "Only you see your phones. Choose which projects alert each one in the app, under Settings." : !isMobileAppEnabled ? "The Supercheck app is turned off on this server. The person who runs the server can turn it on." : "No phone is signed in. The iPhone and Android app is coming soon. Phones that are signed in to the Supercheck app appear here, and ring when you are paged."}
      </p>
      <ul className="@container grid gap-3">
        {phones.map((phone) => (
          <li key={phone.id} className="flex flex-col gap-4 rounded-lg border bg-card p-4 @md:flex-row @md:items-center">
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted">
                <Smartphone className="size-5 text-muted-foreground" />
              </span>
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <p className="truncate font-medium leading-tight" title={phone.name}>{phone.name}</p>
                  {!phone.pushEnabled && (
                    <TableBadge tone="warning" compact className="gap-1"><BellOff className="size-3.5" aria-hidden />Alerts off</TableBadge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">
                  {phone.platform === "ios" ? "iOS" : "Android"}{phone.appVersion ? `, app ${phone.appVersion}` : ""}
                </p>
                <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <span>Last alert {phone.lastPushAt ? <When value={phone.lastPushAt} /> : "never"}</span>
                  <span>Last opened <When value={phone.lastSeenAt} /></span>
                </p>
                {!phone.pushEnabled && (
                  <p className="text-xs text-muted-foreground">Open the app on this phone and allow notifications to get alerts.</p>
                )}
              </div>
            </div>
            <Button variant="outline" size="sm" className="self-start @md:self-center" aria-label={`Sign out ${phone.name}`} onClick={() => setPending(phone)}>
              <LogOut aria-hidden />
              Sign out
            </Button>
          </li>
        ))}
      </ul>

      <AlertDialog open={pending !== null} onOpenChange={(open) => !open && !signOut.isPending && setPending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Sign out {pending?.name}?</AlertDialogTitle>
            <AlertDialogDescription>It stops getting alerts straight away. You can sign in on it again later.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={signOut.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={signOut.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (pending) signOut.mutate(pending);
              }}
            >
              {signOut.isPending ? "Signing out…" : "Sign out"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
