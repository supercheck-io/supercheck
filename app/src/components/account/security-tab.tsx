"use client";
import { useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { toast } from "sonner";
import { Copy, Download, Loader2 } from "lucide-react";
import { authClient, signOut, useSession } from "@/utils/auth-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Checkbox } from "@/components/ui/checkbox";
import { TableBadge } from "@/components/ui/table-badge";
import { ACTION_ICON } from "@/lib/action-icons";
import { hardNavigate } from "@/lib/auth/hard-navigate";

type Step =
  | { kind: "idle" }
  | { kind: "confirm"; action: "enable" | "codes" | "disable" }
  | { kind: "scan"; totpURI: string; backupCodes: string[] }
  | { kind: "codes"; backupCodes: string[] };

type Failure = { code?: string; message?: string } | null | undefined;

/** The secret from an otpauth:// URI, grouped in fours like most apps show it. */
export function setupKey(totpURI: string): string {
  try {
    return (new URL(totpURI).searchParams.get("secret") ?? "").replace(/(.{4})/g, "$1 ").trim();
  } catch {
    return "";
  }
}

function describe(failure: Failure, setup = false): string {
  if (setup && failure?.code === "INVALID_CODE") return "That code didn't work. Enter the current code from your authenticator app.";
  if (failure?.code === "SESSION_NOT_FRESH") return "For your security, sign in again before changing two-factor settings.";
  if (failure?.code === "INVALID_PASSWORD") return "That password is incorrect.";
  if (failure?.code === "INVALID_CODE") return "That code didn't work. Enter the current code from your authenticator app or an unused backup code.";
  return failure?.message || "Something went wrong. Try again.";
}

function CopyText({ value, label = "Copy" }: { value: string; label?: string }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() =>
        navigator.clipboard.writeText(value).then(
          () => toast.success("Copied"),
          () => toast.error("Couldn't copy. Select the text and copy it instead."),
        )
      }
    >
      <Copy className={ACTION_ICON.copy} aria-hidden="true" />
      {label}
    </Button>
  );
}

function BackupCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const text = codes.join("\n");
  function download() {
    const url = URL.createObjectURL(new Blob([`Supercheck backup codes\nEach code works once.\n\n${text}\n`], { type: "text/plain" }));
    const link = Object.assign(document.createElement("a"), { href: url, download: "supercheck-backup-codes.txt" });
    link.click();
    URL.revokeObjectURL(url);
  }
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Save these backup codes somewhere safe, like a password manager. Each one signs you in once if you lose your
        authenticator. They won&apos;t be shown again.
      </p>
      <ul className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-lg border bg-muted/40 p-4 font-mono text-sm tabular-nums" aria-label="Backup codes">
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <CopyText value={text} />
        <Button type="button" variant="outline" size="sm" onClick={download}>
          <Download className={ACTION_ICON.download} aria-hidden="true" />
          Download
        </Button>
      </div>
      <div className="flex items-center gap-2">
        <Checkbox id="codes-saved" checked={saved} onCheckedChange={(v) => setSaved(v === true)} />
        <Label htmlFor="codes-saved" className="font-normal">I saved my backup codes</Label>
      </div>
      <div className="flex justify-end">
        <Button type="button" disabled={!saved} onClick={onDone}>Done</Button>
      </div>
    </div>
  );
}

export function SecurityTab({ onGuardChange }: { onGuardChange?: (guarded: boolean) => void } = {}) {
  const { data: session } = useSession();
  const user = session?.user as { twoFactorEnabled?: boolean | null } | undefined;
  const enabled = !!user?.twoFactorEnabled;
  const impersonating = !!(session?.session as { impersonatedBy?: string | null } | undefined)?.impersonatedBy;
  const [hasPassword, setHasPassword] = useState<boolean | null>(null);
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure>(null);

  const [accountsFailed, setAccountsFailed] = useState(false);
  const [accountsAttempt, setAccountsAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    // A failed lookup must not look like a passwordless account: the form would then omit the password it needs.
    authClient
      .listAccounts()
      .then(({ data }) => {
        if (!live) return;
        if (!data) return setAccountsFailed(true);
        setHasPassword(data.some((account) => account.providerId === "credential"));
      })
      .catch(() => {
        if (live) setAccountsFailed(true);
      });
    return () => {
      live = false;
    };
  }, [accountsAttempt]);

  // Codes on screen are shown once; the account dialog must not close by Escape or an outside click and lose them.
  useEffect(() => {
    onGuardChange?.(busy || step.kind === "scan" || step.kind === "codes");
  }, [busy, step.kind, onGuardChange]);

  function reset() {
    setStep({ kind: "idle" });
    setPassword("");
    setCode("");
    setFailure(null);
  }

  async function run<T>(request: () => Promise<{ data: T | null; error: Failure }>, onData: (data: T) => void) {
    setBusy(true);
    setFailure(null);
    try {
      const { data, error } = await request();
      if (error || !data) return setFailure(error ?? {});
      onData(data);
    } catch {
      setFailure({});
    } finally {
      setBusy(false);
    }
  }

  const passwordBody = hasPassword ? { password } : {};

  function confirm(action: "enable" | "codes" | "disable") {
    if (action === "enable") {
      return run(
        () => authClient.twoFactor.enable(passwordBody as { password: string }),
        (data) => {
          if (!("totpURI" in data)) return setFailure({}); // Only authenticator apps are configured.
          setPassword("");
          setStep({ kind: "scan", totpURI: data.totpURI, backupCodes: data.backupCodes });
        },
      );
    }
    if (action === "codes") {
      return run(
        // The server also requires a current code here (see lib/auth/two-factor.ts).
        () => authClient.$fetch<{ backupCodes: string[] }>("/two-factor/generate-backup-codes", { method: "POST", body: { ...passwordBody, code: code.trim() } }) as Promise<{ data: { backupCodes: string[] } | null; error: Failure }>,
        (data) => {
          setPassword("");
          setCode("");
          setStep({ kind: "codes", backupCodes: data.backupCodes });
          authClient.$store.notify("$sessionSignal");
        },
      );
    }
    // The server also requires a current code to turn the factor off (see lib/auth/two-factor.ts).
    return run(
      () => authClient.$fetch<{ status: boolean }>("/two-factor/disable", { method: "POST", body: { ...passwordBody, code: code.trim() } }) as Promise<{ data: { status: boolean } | null; error: Failure }>,
      () => {
        reset();
        // A raw $fetch skips the client's session refresh, so the badge would still say On.
        authClient.$store.notify("$sessionSignal");
        toast.success("Two-factor authentication turned off");
      },
    );
  }

  function verifySetup(event: React.FormEvent, backupCodes: string[]) {
    event.preventDefault();
    void run(
      () => authClient.twoFactor.verifyTotp({ code: code.trim() }),
      () => {
        setCode("");
        setStep({ kind: "codes", backupCodes });
        toast.success("Two-factor authentication turned on");
      },
    );
  }

  const error = failure && (
    <Alert variant="error" role="alert">
      <AlertDescription>
        {describe(failure, step.kind === "scan")}
        {failure.code === "SESSION_NOT_FRESH" && (
          <Button
            type="button"
            variant="link"
            className="h-auto p-0 pl-1"
            onClick={() => signOut({ fetchOptions: { onSuccess: () => hardNavigate("/sign-in") } })}
          >
            Sign in again
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );

  return (
    <section className="space-y-4" aria-labelledby="two-factor-title">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h3 id="two-factor-title" className="text-sm font-semibold">Two-factor authentication</h3>
          <p className="text-xs text-muted-foreground">
            Ask for a code from an authenticator app, like 1Password, Google Authenticator or Authy, when you sign in.
          </p>
        </div>
        <TableBadge tone={enabled ? "success" : "neutral"}>{enabled ? "On" : "Off"}</TableBadge>
      </div>

      {impersonating && (
        <Alert variant="info">
          <AlertDescription>Two-factor settings can&apos;t be viewed or changed while impersonating.</AlertDescription>
        </Alert>
      )}

      {!impersonating && accountsFailed && hasPassword === null && (
        <Alert variant="error" role="alert">
          <AlertDescription>
            Couldn&apos;t load your sign-in methods.
            <Button
              type="button"
              variant="link"
              className="h-auto p-0 pl-1"
              onClick={() => {
                setAccountsFailed(false);
                setAccountsAttempt((n) => n + 1);
              }}
            >
              Try again
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {!impersonating && step.kind === "idle" && (
        <div className="flex flex-wrap justify-end gap-2">
          {enabled ? (
            <>
              <Button type="button" variant="outline" disabled={hasPassword === null} onClick={() => setStep({ kind: "confirm", action: "codes" })}>
                New backup codes
              </Button>
              <Button type="button" variant="outline" disabled={hasPassword === null} onClick={() => setStep({ kind: "confirm", action: "disable" })}>
                Turn off
              </Button>
            </>
          ) : (
            <Button type="button" disabled={hasPassword === null} onClick={() => setStep({ kind: "confirm", action: "enable" })}>
              Set up two-factor authentication
            </Button>
          )}
        </div>
      )}

      {step.kind === "confirm" && (
        <form
          className="space-y-4 rounded-lg border p-4"
          onSubmit={(event) => {
            event.preventDefault();
            void confirm(step.action);
          }}
        >
          <p className="text-sm">
            {step.action === "enable" && "Confirm it's you to start setup."}
            {step.action === "codes" && "Confirm it's you to create new backup codes. Your current codes will stop working."}
            {step.action === "disable" &&
              "Turning this off means your password alone signs you in. Your other sessions will be signed out."}
          </p>
          {hasPassword && (
            <div className="space-y-2">
              <Label htmlFor="two-factor-password">Password</Label>
              <Input id="two-factor-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required autoFocus />
            </div>
          )}
          {step.action !== "enable" && (
            <div className="space-y-2">
              <Label htmlFor="two-factor-disable-code">Authentication or backup code</Label>
              <Input id="two-factor-disable-code" autoComplete="one-time-code" spellCheck={false} className="font-mono" value={code} onChange={(e) => setCode(e.target.value)} required autoFocus={!hasPassword} />
            </div>
          )}
          {error}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={reset} disabled={busy}>Cancel</Button>
            <Button type="submit" variant={step.action === "disable" ? "destructive" : "default"} disabled={busy}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
              {step.action === "enable" ? "Continue" : step.action === "codes" ? "Create new codes" : "Turn off"}
            </Button>
          </div>
        </form>
      )}

      {step.kind === "scan" && (
        <form className="space-y-4 rounded-lg border p-4" onSubmit={(event) => verifySetup(event, step.backupCodes)}>
          <ol className="list-decimal space-y-4 pl-4 text-sm marker:text-muted-foreground">
            <li className="space-y-3">
              <p>Scan this QR code with your authenticator app.</p>
              {/* Rendered in the browser: the secret never goes to a QR service. White backing keeps it scannable in dark mode. */}
              <div className="w-fit rounded-lg border bg-white p-3">
                <QRCodeSVG value={step.totpURI} size={168} level="M" marginSize={0} title="Two-factor setup QR code" />
              </div>
              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer select-none">Can&apos;t scan it? Enter a setup key instead</summary>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <code className="break-all rounded-md bg-muted px-2 py-1 font-mono text-foreground">{setupKey(step.totpURI)}</code>
                  <CopyText value={setupKey(step.totpURI).replace(/ /g, "")} label="Copy key" />
                </div>
              </details>
            </li>
            <li className="space-y-2">
              <Label htmlFor="two-factor-setup-code">Enter the 6-digit code it shows</Label>
              <Input
                id="two-factor-setup-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                className="max-w-40 font-mono tracking-[0.3em]"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
                required
              />
            </li>
          </ol>
          {error}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={reset} disabled={busy}>Cancel</Button>
            <Button type="submit" disabled={busy || code.length !== 6}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
              Turn on
            </Button>
          </div>
        </form>
      )}

      {step.kind === "codes" && <BackupCodes codes={step.backupCodes} onDone={reset} />}
    </section>
  );
}
