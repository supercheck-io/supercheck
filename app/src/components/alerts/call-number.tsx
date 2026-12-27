"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, PhoneCall, Trash2 } from "lucide-react";
import { toast } from "sonner";

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ListErrorState } from "@/components/shared/list-states";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { TableBadge } from "@/components/ui/table-badge";
import { ACTION_ICON } from "@/lib/action-icons";
import type { CallNumberView } from "@/lib/on-call/call-number";

const KEY = ["call-number"];
const PATH = "/api/me/call-number";

async function send(method: "POST" | "PATCH" | "DELETE", path = PATH, body?: object) {
  const response = await fetch(path, { method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
  if (!response.ok) throw new Error(((await response.json().catch(() => null)) as { error?: string } | null)?.error ?? "Something went wrong. Try again.");
}

/** The number Supercheck phones when this person does not answer a page. Nothing where no calls are made, or for an admin who is impersonating them. */
export function CallNumber() {
  const queryClient = useQueryClient();
  const { data, error, refetch } = useQuery({
    queryKey: KEY,
    queryFn: async () => {
      const response = await fetch(PATH);
      if (!response.ok) throw new Error("Could not load your number");
      return (await response.json()) as CallNumberView | null;
    },
    // Personal: not kept in the browser.
    meta: { persist: false },
  });
  const [number, setNumber] = useState("");
  const [code, setCode] = useState("");
  const [again, setAgain] = useState(false);
  const [removing, setRemoving] = useState(false);
  const { mutate, isPending, variables } = useMutation({
    mutationFn: ({ run }: { name: string; run: () => Promise<void>; done: string; after?: () => void }) => run(),
    onSuccess: (_, { done, after }) => { toast.success(done); after?.(); },
    onError: (error) => toast.error(error.message),
    onSettled: () => queryClient.invalidateQueries({ queryKey: KEY }),
  });
  if (error && !data) return <ListErrorState title="Failed to load your number" error={error} onRetry={() => refetch()} />;
  if (!data) return null;

  const busy = (name: string) => isPending && variables?.name === name && <Loader2 className="size-4 animate-spin" aria-hidden />;
  const saved = data.number;
  const entering = !saved || (!saved.verified && again);
  const call = (event: React.FormEvent) => {
    event.preventDefault();
    mutate({ name: "call", run: () => send("POST", PATH, { number }), done: "We are calling you with a code", after: () => { setAgain(false); setCode(""); } });
  };
  const verify = (event: React.FormEvent) => {
    event.preventDefault();
    mutate({ name: "verify", run: () => send("PATCH", PATH, { code }), done: "Number verified", after: () => { setNumber(""); setCode(""); } });
  };

  return (
    <section aria-labelledby="call-number" className="space-y-3">
      <div className="space-y-1">
        <h2 id="call-number" className="text-sm font-semibold">Phone calls</h2>
        <p className="max-w-prose text-sm text-muted-foreground">When you do not answer a page, Supercheck can call you. Your escalation policy decides whether it does.</p>
      </div>
      <div className="rounded-lg border bg-card p-4">
        {!data.available && !saved ? (
          <p className="text-sm text-muted-foreground">You can add a number when you can be on call in an organization whose plan includes phone calls.</p>
        ) : entering ? (
          <form onSubmit={call} className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor="call-number-input">Phone number, with country code</Label>
              <div className="flex flex-wrap gap-2">
                <Input id="call-number-input" type="tel" autoComplete="tel" className="w-full sm:w-64" placeholder="+49 151 23456789" maxLength={40} value={number} onChange={(event) => setNumber(event.target.value)} aria-describedby="call-number-consent" />
                <Button type="submit" disabled={isPending || !number.trim()}>{busy("call")}Call me with a code</Button>
                {saved && <Button type="button" variant="outline" disabled={isPending} onClick={() => setAgain(false)}>Cancel</Button>}
              </div>
            </div>
            <p id="call-number-consent" className="max-w-prose text-xs text-muted-foreground">By verifying this number you agree that Supercheck calls it when you are on call and do not answer a page, and when someone sends a test page. Only you can see it. Remove it at any time to stop the calls.</p>
          </form>
        ) : saved.verified ? (
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex min-w-0 flex-1 basis-56 items-center gap-3">
              <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted"><PhoneCall className="size-5 text-muted-foreground" /></span>
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-medium leading-tight">Number ending in {saved.lastDigits}</p>
                <TableBadge tone="success" compact>Verified</TableBadge>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" disabled={isPending || !data.available} onClick={() => mutate({ name: "test", run: () => send("POST", `${PATH}/test`), done: "We are calling you" })}>{busy("test") || <PhoneCall aria-hidden className={ACTION_ICON.run} />}Call me to test</Button>
              <Button variant="outline" size="sm" disabled={isPending} onClick={() => setRemoving(true)}><Trash2 aria-hidden className={ACTION_ICON.delete} />Remove</Button>
            </div>
            {!data.available && <p className="basis-full text-xs text-muted-foreground">You are not called now: your organization&apos;s plan has no phone calls, or you cannot be on call there.</p>}
          </div>
        ) : (
          <form onSubmit={verify} className="space-y-3">
            <div className="space-y-2">
              <Label htmlFor="call-number-code">Code from the call to the number ending in {saved.lastDigits}</Label>
              <div className="flex flex-wrap gap-2">
                <Input id="call-number-code" inputMode="numeric" autoComplete="one-time-code" className="w-full tabular-nums sm:w-40" placeholder="Six digits" maxLength={12} value={code} onChange={(event) => setCode(event.target.value)} />
                <Button type="submit" disabled={isPending || code.replace(/\D/g, "").length !== 6}>{busy("verify")}Verify number</Button>
                <Button type="button" variant="outline" disabled={isPending} onClick={() => setAgain(true)}>Call again</Button>
                <Button type="button" variant="ghost" disabled={isPending} onClick={() => setRemoving(true)}>Remove</Button>
              </div>
            </div>
            <p className="text-xs text-muted-foreground">The code is valid for 10 minutes.</p>
          </form>
        )}
      </div>

      <AlertDialog open={removing} onOpenChange={(open) => !isPending && setRemoving(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove the number ending in {saved?.lastDigits}?</AlertDialogTitle>
            <AlertDialogDescription>Supercheck stops calling you. App alerts and emails go on as before.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={isPending} onClick={(event) => {
              event.preventDefault();
              mutate({ name: "remove", run: () => send("DELETE"), done: "Number removed", after: () => { setRemoving(false); setAgain(false); setNumber(""); setCode(""); } });
            }}>{isPending ? "Removing…" : "Remove"}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
