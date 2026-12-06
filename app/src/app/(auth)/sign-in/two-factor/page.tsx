"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { authClient } from "@/utils/auth-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { AuthBackLink, AuthCallout, AuthCard, AuthHeader, AuthLoading } from "@/components/auth/auth-shell";
import { buildOAuthResumePath, sanitizeChallengeNext } from "@/lib/auth/safe-next-path";
import { continueAfterSignIn } from "@/lib/auth/after-sign-in";
import { parseInviteToken } from "@/lib/validations/auth";
import { challengeError } from "@/lib/auth/two-factor-errors";

export default function TwoFactorPage() {
  return (
    <Suspense fallback={<AuthLoading />}>
      <TwoFactorChallenge />
    </Suspense>
  );
}

function TwoFactorChallenge() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [useBackup, setUseBackup] = useState(false);
  const [code, setCode] = useState("");
  const [trustDevice, setTrustDevice] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; restart?: boolean } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  // The field is disabled while a code is checked; give focus back so the next attempt can be typed straight away.
  useEffect(() => {
    if (!busy && !error?.restart) input.current?.focus();
  }, [busy, error]);

  // Password sign-in forwards its own query; GitHub/Google sign-in arrives with `next` set by the server gate.
  const inviteToken = useMemo(() => parseInviteToken(searchParams.get("invite")), [searchParams]);
  const nextPath = useMemo(
    () => buildOAuthResumePath(searchParams) ?? sanitizeChallengeNext(searchParams.get("next")),
    [searchParams],
  );
  const signInHref = `/sign-in${searchParams.toString() ? `?${searchParams.toString()}` : ""}`;

  async function verify(value: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { error: failure } = useBackup
        ? await authClient.twoFactor.verifyBackupCode({ code: value.trim(), trustDevice })
        : await authClient.twoFactor.verifyTotp({ code: value, trustDevice });
      if (failure) {
        setError(challengeError(failure.code, useBackup, failure.status));
        if (failure.status !== 429) setCode("");
        return;
      }
      await continueAfterSignIn({ inviteToken, nextPath, push: router.push });
    } catch {
      setError({ message: "Something went wrong. Try again." });
    } finally {
      setBusy(false);
    }
  }

  function onCodeChange(raw: string) {
    if (useBackup) return setCode(raw.slice(0, 32));
    const digits = raw.replace(/\D/g, "").slice(0, 6);
    setCode(digits);
    // Six digits is a complete authenticator code; submit like other apps do. Backup codes are submitted by hand.
    if (digits.length === 6) void verify(digits);
  }

  function switchMethod() {
    setUseBackup((value) => !value);
    setCode("");
    setError(null);
  }

  return (
    <AuthCard>
      <AuthHeader
        title="Two-factor authentication"
        description={
          useBackup
            ? "Enter one of the backup codes you saved when you set up two-factor authentication."
            : "Enter the 6-digit code from your authenticator app."
        }
      />
      {error && (
        <AuthCallout variant="error">
          {error.message}
          {error.restart && (
            <>
              {" "}
              <Link href={signInHref} className="font-medium underline underline-offset-4">
                Sign in again
              </Link>
            </>
          )}
        </AuthCallout>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void verify(code);
        }}
      >
        <FieldGroup>
          <div className="flex items-center gap-2">
            <Checkbox id="trust-device" checked={trustDevice} onCheckedChange={(v) => setTrustDevice(v === true)} disabled={busy} />
            <Label htmlFor="trust-device" className="font-normal">
              Don&apos;t ask again on this device for 30 days
            </Label>
          </div>
          <Field>
            <FieldLabel htmlFor="two-factor-code">{useBackup ? "Backup code" : "Authentication code"}</FieldLabel>
            <Input
              id="two-factor-code"
              ref={input}
              key={useBackup ? "backup" : "totp"}
              value={code}
              onChange={(event) => onCodeChange(event.target.value)}
              autoFocus
              autoComplete={useBackup ? "off" : "one-time-code"}
              inputMode={useBackup ? "text" : "numeric"}
              spellCheck={false}
              placeholder={useBackup ? "xxxxx-xxxxx" : undefined}
              className={useBackup ? "font-mono" : "font-mono text-lg tracking-[0.4em]"}
              disabled={busy || !!error?.restart}
              required
            />
          </Field>
          <Button type="submit" size="lg" className="w-full" disabled={busy || !!error?.restart || code.trim().length === 0}>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            Verify
          </Button>
          <Button type="button" variant="ghost" size="sm" className="mx-auto" onClick={switchMethod} disabled={busy}>
            {useBackup ? "Use your authenticator app" : "Use a backup code"}
          </Button>
        </FieldGroup>
      </form>
      <p className="text-center text-xs text-muted-foreground">
        Lost your authenticator and backup codes? Contact support to reset two-factor authentication.
      </p>
      <AuthBackLink href={signInHref} />
    </AuthCard>
  );
}
