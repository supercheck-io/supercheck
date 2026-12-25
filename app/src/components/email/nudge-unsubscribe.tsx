"use client";

import { useState } from "react";
import { CheckCircle2, Loader2, Mail, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { unsubscribeFromNudges } from "@/actions/unsubscribe-from-nudges";

const ACCOUNT_EMAILS = "Emails about your account still go out, such as when your trial is ending or has ended, or your browser minutes run low.";

/** Only the button opts out: mail scanners open links, so loading the page must change nothing. */
export function NudgeUnsubscribe({ token }: { token: string }) {
  const [state, setState] = useState<"idle" | "sending" | "done" | "failed">("idle");

  const unsubscribe = async () => {
    setState("sending");
    const result = await unsubscribeFromNudges(token).catch(() => ({ success: false }));
    setState(result.success ? "done" : "failed");
  };

  if (state === "done") {
    return (
      <div className="text-center py-8" role="status">
        <CheckCircle2 className="h-16 w-16 text-green-600 mx-auto mb-4" />
        <h1 className="text-2xl font-semibold mb-2">Setup emails are off</h1>
        <p className="text-muted-foreground">{ACCOUNT_EMAILS}</p>
      </div>
    );
  }

  return (
    <div className="text-center py-8">
      {state === "failed" ? <XCircle className="h-16 w-16 text-red-600 mx-auto mb-4" /> : <Mail className="h-16 w-16 text-muted-foreground mx-auto mb-4" />}
      <h1 className="text-2xl font-semibold mb-2">Stop setup emails</h1>
      <p className="text-muted-foreground mb-2">Stop setup reminders and tips from Supercheck.</p>
      <p className="text-sm text-muted-foreground mb-6">{ACCOUNT_EMAILS}</p>
      {state === "failed" && (
        <p className="text-sm text-destructive mb-4" role="alert">That did not work. Try again in a few minutes, or reply to the email.</p>
      )}
      <Button size="lg" onClick={unsubscribe} disabled={state === "sending"}>
        {state === "sending" && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
        Unsubscribe
      </Button>
    </div>
  );
}
