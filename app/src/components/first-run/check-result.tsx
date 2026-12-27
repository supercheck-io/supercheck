"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Loader2, ShieldAlert } from "lucide-react";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { TableBadge } from "@/components/ui/table-badge";
import { useAppConfig } from "@/hooks/use-app-config";
import { useSaveAttribution } from "@/hooks/use-project-setup";
import { track } from "@/lib/analytics/track";
import { HEARD_ABOUT_OPTIONS } from "@/lib/attribution";
import type { CheckResult, Outcome } from "./first-monitor";
import { HowItWorks } from "./how-it-works";

export const ALLOW_CHECKS_URL = "https://supercheck.io/docs/app/monitor#allow-supercheck";

/** Focused when a new screen replaces the last one, so a keyboard or screen reader starts at its title. */
function Title({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <h1 tabIndex={-1} ref={ref} className="text-2xl font-semibold tracking-tight outline-none sm:text-3xl">
      {children}
    </h1>
  );
}

function Line({ done, children, detail }: { done: boolean; children: React.ReactNode; detail?: string }) {
  return (
    <li className="flex items-start gap-3 p-4">
      {done ? <Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" /> : <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden="true" />}
      <span className="text-sm">
        <span className="font-medium">{children}</span>
        {detail ? <span className="block text-muted-foreground">{detail}</span> : null}
      </span>
    </li>
  );
}

/** The check while it runs. The certificate line appears once the check has really read it. */
export function RunningCheck({ host, result, slow, waitSeconds, onContinue }: { host: string; result: CheckResult | null; slow: boolean; waitSeconds: number; onContinue: () => void }) {
  const certificate = result?.details?.sslCertificate;
  return (
    <div className="space-y-6" data-testid="first-run-running">
      <div className="space-y-2">
        <Title>Checking {host}</Title>
        <p className="text-sm text-muted-foreground" role="status">
          {slow
            ? "This is taking longer than usual. We keep watching, and email you if something is wrong."
            : waitSeconds > 0
              ? `We checked this a moment ago. The next check starts in about ${waitSeconds} seconds.`
              : "This usually takes a few seconds."}
        </p>
      </div>
      <ul className="divide-y rounded-lg border">
        <Line done>Found the address</Line>
        {certificate?.valid && certificate.validTo ? (
          <Line done detail={`The certificate is valid until ${new Date(certificate.validTo).toLocaleDateString(undefined, { dateStyle: "long" })}`}>
            Connected securely
          </Line>
        ) : null}
        <Line done={Boolean(result)}>{result ? "The page answered" : "Waiting for the page"}</Line>
      </ul>
      {slow ? (
        <Button variant="outline" onClick={onContinue}>
          Continue
        </Button>
      ) : null}
    </div>
  );
}

function HeardAbout({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
      <Label htmlFor="heard-about" className="text-muted-foreground">
        How did you hear about us?
      </Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id="heard-about" data-testid="heard-about" className="w-full sm:w-44">
          <SelectValue placeholder="Choose, or skip" />
        </SelectTrigger>
        <SelectContent>
          {HEARD_ABOUT_OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Up, or the way on after a failed check: the picture of what happens next and the way to the dashboard. */
export function Watching({ host, up, everyMinutes, onDone }: { host: string; up: Extract<Outcome, { kind: "up" }> | null; everyMinutes: number; onDone: () => void }) {
  const { isSelfHosted, isFetched, error } = useAppConfig();
  const { mutate: save } = useSaveAttribution();
  const [heardAbout, setHeardAbout] = useState("");
  const finish = () => {
    if (heardAbout) {
      save({ heardAbout });
      void track("heard_about_answered", { answer: heardAbout });
    }
    onDone();
  };
  return (
    <div className="space-y-8" data-testid="first-run-watching">
      <div className="space-y-2">
        {up ? <TableBadge tone="success">Up</TableBadge> : null}
        <Title>{up ? "Your site is up. We're watching it now." : `We're watching ${host}`}</Title>
        <p className="text-sm text-muted-foreground">
          {up ? `${host} answered${up.ms === null ? "" : ` in ${up.ms} ms`}. ` : ""}We check {up ? "again" : "it"} every {everyMinutes} minutes, day and night.
        </p>
      </div>
      <section aria-labelledby="how-it-works" className="space-y-5 rounded-xl border p-5 sm:p-6">
        <h2 id="how-it-works" className="text-sm font-semibold">
          What happens when something breaks
        </h2>
        <HowItWorks />
      </section>
      <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
        <Button size="lg" onClick={finish}>
          Go to your Command Center
        </Button>
        {isFetched && !error && !isSelfHosted ? <HeardAbout value={heardAbout} onChange={setHeardAbout} /> : null}
      </div>
    </div>
  );
}

/** A first check that did not find the page working. The monitor stays, so nothing here is a dead end. */
export function FailedCheck({
  host,
  outcome,
  everyMinutes,
  busy,
  error,
  onCheckAgain,
  onContinue,
  onChangeAddress,
  onAccept,
}: {
  host: string;
  outcome: Exclude<Outcome, { kind: "up" }>;
  everyMinutes: number;
  busy: boolean;
  error: string | null;
  /** Left out on a plan that runs no check on request. */
  onCheckAgain?: () => void;
  onContinue: () => void;
  onChangeAddress: () => void;
  /** Refused only: count this answer as working. */
  onAccept: (code: number) => void;
}) {
  const refused = outcome.kind === "refused";
  return (
    <div className="space-y-6" data-testid="first-run-failed">
      <div className="space-y-2">
        {refused ? (
          <TableBadge tone="warning">
            <ShieldAlert aria-hidden="true" /> Refused
          </TableBadge>
        ) : (
          <TableBadge tone="danger">Down</TableBadge>
        )}
        <Title>{refused ? "Your site turned our check away" : outcome.kind === "error" ? "Your site answered with an error" : "We can't open your site"}</Title>
        <p className="text-sm text-muted-foreground">
          {refused
            ? `It answered with error ${outcome.code}. Your site may be fine for people, but a firewall or bot protection stopped us.`
            : outcome.kind === "error"
              ? `${host} returned error ${outcome.code}. The server is there, but the page is not working.`
              : `${host} did not give us a page we can use.`}
        </p>
        {outcome.kind === "unreachable" && outcome.reason ? <p className="break-words text-sm text-muted-foreground">Reason: {outcome.reason}</p> : null}
      </div>

      {refused ? (
        <Alert variant="info" role="note">
          <p className="text-sm font-semibold">Two ways to fix it</p>
          <p className="text-sm">Allow Supercheck in your firewall, or count this answer as working if it is normal for this page.</p>
        </Alert>
      ) : (
        <Alert variant="warning" role="note">
          <p className="text-sm font-semibold">We are still watching it</p>
          <p className="text-sm">We check again in {everyMinutes} minutes. If it still fails, we email you then and once it works.</p>
        </Alert>
      )}

      {error ? (
        <Alert variant="error" role="alert">
          <p className="text-sm">{error}</p>
        </Alert>
      ) : null}

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {onCheckAgain ? (
          <Button disabled={busy} onClick={onCheckAgain}>
            Check again
          </Button>
        ) : null}
        {refused ? (
          <>
            <Button variant="outline" asChild>
              <a href={ALLOW_CHECKS_URL} target="_blank" rel="noreferrer">
                How to allow us
              </a>
            </Button>
            <Button variant="outline" disabled={busy} onClick={() => onAccept(outcome.code)}>
              Count {outcome.code} as working
            </Button>
          </>
        ) : null}
        <Button variant="outline" disabled={busy} onClick={onContinue}>
          Continue
        </Button>
        {refused ? null : (
          <Button variant="outline" disabled={busy} onClick={onChangeAddress}>
            Change address
          </Button>
        )}
      </div>
    </div>
  );
}
