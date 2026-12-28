"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";

import { AuthCallout } from "@/components/auth/auth-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { signOutAndClear } from "@/lib/auth/sign-out";

type Organization = { id: string; name: string; hasActiveSubscription: boolean };
type Preview = { organizations: Organization[]; blocked: string | null };

export function DeleteAccount({ email }: { email: string }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [typed, setTyped] = useState("");
  const [phase, setPhase] = useState<"idle" | "deleting" | "done">("idle");
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const response = await fetch("/api/me/account");
      if (!response.ok) throw new Error();
      setPreview((await response.json()) as Preview);
    } catch {
      setError("Could not load what your account holds. Check your connection and try again.");
    }
  }, []);
  useEffect(() => {
    // Deferred, so the first render is not followed by a second one in the same pass.
    const timer = setTimeout(() => void load(), 0);
    return () => clearTimeout(timer);
  }, [load]);

  const confirmed = typed.trim().toLowerCase() === email.toLowerCase();

  async function remove(event: React.FormEvent) {
    event.preventDefault();
    if (!confirmed || !preview || phase !== "idle") return;
    setPhase("deleting");
    setError(null);
    try {
      const response = await fetch("/api/me/account", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmDeleteOrganizationIds: preview.organizations.map((org) => org.id) }),
      });
      const body = (await response.json().catch(() => ({}))) as { error?: string; code?: string; organizations?: Organization[] };
      if (response.ok) {
        // The session is gone already; this only clears what the browser kept.
        await signOutAndClear().catch(() => undefined);
        setPhase("done");
        return;
      }
      if (body.code === "REAUTH_REQUIRED") setNeedsSignIn(true);
      else {
        if (body.organizations) setPreview({ ...preview, organizations: body.organizations });
        setError(body.error ?? "Could not delete your account. Try again.");
      }
    } catch {
      setError("Lost contact with Supercheck. Reload the page to see whether your account was deleted.");
    }
    setPhase("idle");
  }

  async function signInAgain() {
    await signOutAndClear().catch(() => undefined);
    window.location.replace(`/sign-in?next=${encodeURIComponent("/account/delete")}`);
  }

  if (phase === "done") return <AuthCallout variant="success" live>Your account is deleted and you are signed out everywhere.</AuthCallout>;
  if (needsSignIn) {
    return (
      <div className="flex flex-col gap-4">
        <AuthCallout variant="info">For your safety, sign in again first. Then you have a few minutes to delete the account.</AuthCallout>
        <Button size="lg" className="w-full" onClick={() => void signInAgain()}>Sign in again</Button>
      </div>
    );
  }
  if (!preview) {
    return error ? (
      <div className="flex flex-col gap-4">
        <AuthCallout variant="error">{error}</AuthCallout>
        <Button variant="outline" size="lg" className="w-full" onClick={() => void load()}>Try again</Button>
      </div>
    ) : (
      <p role="status" className="flex items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading…</p>
    );
  }
  if (preview.blocked) {
    return (
      <div className="flex flex-col gap-4">
        <AuthCallout variant="warning">{preview.blocked}</AuthCallout>
        <Button asChild variant="outline" size="lg" className="w-full"><Link href="/">Back to Supercheck</Link></Button>
      </div>
    );
  }
  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void remove(event)}>
      <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
        <li>Your profile, API keys and sign-ins are deleted straight away. This cannot be undone.</li>
        <li>Tests, monitors and incidents you made in a team stay with that team.</li>
        {preview.organizations.length > 0 && (
          <li>
            You are the only member of these organizations, so they are deleted too:
            <ul className="mt-1 list-none space-y-1">
              {preview.organizations.map((org) => (
                <li key={org.id} className="break-words font-medium text-foreground">
                  {org.name}
                  {org.hasActiveSubscription && <span className="font-normal text-muted-foreground"> (its subscription stops renewing)</span>}
                </li>
              ))}
            </ul>
          </li>
        )}
      </ul>
      <div className="space-y-2">
        <Label htmlFor="delete-account-confirm">Type your email to confirm</Label>
        <Input id="delete-account-confirm" type="email" inputMode="email" autoComplete="off" autoCapitalize="none" value={typed} placeholder={email} disabled={phase !== "idle"} onChange={(event) => setTyped(event.target.value)} />
      </div>
      {error && <AuthCallout variant="error">{error}</AuthCallout>}
      <Button type="submit" variant="destructive" size="lg" className="w-full" disabled={!confirmed || phase !== "idle"}>
        {phase === "deleting" && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
        Delete my account
      </Button>
      <Button asChild variant="ghost" size="lg" className="w-full"><Link href="/">Keep my account</Link></Button>
    </form>
  );
}
