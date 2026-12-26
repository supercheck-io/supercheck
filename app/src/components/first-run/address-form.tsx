"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FieldError, normalizeAddress } from "./first-monitor";

const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

export interface AddressFormValues {
  url: string;
  email: string;
  setupEmails: boolean;
}

/** The one form of setup. In `change` mode only the address is asked. */
export function AddressForm({
  mode = "start",
  initialUrl = "",
  initialEmail = "",
  everyMinutes,
  asksSetupEmails = false,
  disabled = false,
  onSubmit,
  onSkip,
}: {
  mode?: "start" | "change";
  initialUrl?: string;
  initialEmail?: string;
  everyMinutes: number;
  /** Only a new Cloud account gets setup emails, so only it is asked. */
  asksSetupEmails?: boolean;
  disabled?: boolean;
  /** Rejects with a FieldError to keep the form open. */
  onSubmit: (values: AddressFormValues) => Promise<void>;
  /** start: go to the dashboard without a website. change: back to the result. */
  onSkip: (setupEmails: boolean) => Promise<void> | void;
}) {
  const [url, setUrl] = useState(initialUrl);
  const [email, setEmail] = useState(initialEmail);
  const [setupEmails, setSetupEmails] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field: FieldError["field"]; message: string } | null>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);

  // The session can load after the form: fill the signup email in unless something was typed.
  const [touchedEmail, setTouchedEmail] = useState(false);
  const shownEmail = touchedEmail ? email : email || initialEmail;

  // Bring the person to the field that needs a fix.
  useEffect(() => {
    if (error?.field === "url") urlRef.current?.focus();
    if (error?.field === "email") emailRef.current?.focus();
  }, [error]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || disabled) return;
    const address = normalizeAddress(url);
    if (!address) return setError({ field: "url", message: url.trim() ? "Enter a web address, such as example.com." : "Enter the address of your website." });
    if (mode === "start" && !EMAIL.test(shownEmail.trim())) return setError({ field: "email", message: "Enter one email address." });
    setBusy(true);
    setError(null);
    try {
      await onSubmit({ url: address, email: shownEmail.trim(), setupEmails });
    } catch (cause) {
      setError(cause instanceof FieldError ? { field: cause.field, message: cause.message } : { field: "form", message: "Something went wrong. Try again." });
      setBusy(false);
    }
  };

  const describe = (field: "url" | "email") => (error?.field === field ? `first-${field}-error` : `first-${field}-help`);
  const note = (field: "url" | "email", help: string) =>
    error?.field === field ? (
      <p id={`first-${field}-error`} role="alert" className="text-xs text-failure">
        {error.message}
      </p>
    ) : (
      <p id={`first-${field}-help`} className="text-xs text-muted-foreground">
        {help}
      </p>
    );

  return (
    <form onSubmit={submit} noValidate className="space-y-6" data-testid="first-run-form">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{mode === "start" ? "What should we watch?" : "Change the address"}</h1>
        <p className="text-sm text-muted-foreground">We check it every {everyMinutes} minutes and email you if it stops working.</p>
      </div>

      <div className="space-y-2">
        <Label htmlFor="first-url">Website address</Label>
        <Input
          id="first-url"
          ref={urlRef}
          autoFocus
          inputMode="url"
          autoComplete="url"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="example.com"
          maxLength={2048}
          value={url}
          disabled={disabled}
          readOnly={busy}
          aria-invalid={error?.field === "url"}
          aria-describedby={describe("url")}
          onChange={(event) => setUrl(event.target.value)}
        />
        {note("url", "Any public page, such as your home page or checkout.")}
      </div>

      {mode === "start" ? (
        <div className="space-y-2">
          <Label htmlFor="first-email">Email for alerts</Label>
          <Input
            id="first-email"
            ref={emailRef}
            type="email"
            autoComplete="email"
            maxLength={254}
            value={shownEmail}
            disabled={disabled}
            readOnly={busy}
            aria-invalid={error?.field === "email"}
            aria-describedby={describe("email")}
            onChange={(event) => {
              setTouchedEmail(true);
              setEmail(event.target.value);
            }}
          />
          {note("email", "From your sign-up. You can add Slack or Teams later.")}
        </div>
      ) : null}

      {asksSetupEmails ? (
        <div className="flex items-start gap-2.5">
          <Checkbox id="setup-emails" className="mt-0.5" checked={setupEmails} disabled={busy || disabled} onCheckedChange={(checked) => setSetupEmails(checked === true)} aria-describedby="setup-emails-help" />
          <div className="space-y-1">
            <Label htmlFor="setup-emails">Email me setup tips during my trial</Label>
            <p id="setup-emails-help" className="text-xs text-muted-foreground">
              One or two emails. Each has an unsubscribe link.
            </p>
          </div>
        </div>
      ) : null}

      {error?.field === "form" ? (
        <Alert variant="error" role="alert">
          <p className="text-sm">{error.message}</p>
        </Alert>
      ) : null}

      <div className="space-y-2">
        <Button type="submit" size="lg" className="w-full" disabled={busy || disabled}>
          {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
          {busy ? "Checking the address" : mode === "change" ? "Save and check" : error ? "Try again" : "Start checking"}
        </Button>
        <Button type="button" variant="ghost" className="w-full whitespace-normal" disabled={busy} onClick={() => void onSkip(setupEmails)}>
          {mode === "start" ? "I don't have a website to check yet" : "Back"}
        </Button>
      </div>
    </form>
  );
}
