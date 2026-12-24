"use client";

import { useEffect, useRef, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SETUP_LIMITS, stripUrl } from "@/lib/setup/draft-schema";
import { PROJECT_HEADER } from "../create-runner";
import { ScanPanel } from "./scan-panel";
import { checkSetupProject, fetchJson, postJson, responseError, type StepProps } from "./step-types";

/** Secret names are 4-20 chars, uppercase (createVariableSchema). */
const TEST_ACCOUNT_USER = "SETUP_TEST_USER";
const TEST_ACCOUNT_PASSWORD = "SETUP_TEST_PASS";

/** A bare host such as example.com/login, with an optional port. */
const BARE_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?([/?#]|$)/i;

/** The address to use for what was typed. People often leave out https://, so a bare host is read as https. */
function typedUrl(value: string): string | null {
  const text = value.trim();
  const url = stripUrl(BARE_HOST.test(text) ? `https://${text}` : text);
  // The added https:// must not push the address past what the draft and the scan accept.
  return url && url.length <= SETUP_LIMITS.maxUrlChars ? url : null;
}

export function AppStep({ response, draft, patchDraft, readOnly, scan, setScan, canContinue }: StepProps) {
  const [url, setUrl] = useState(draft.app?.url ?? "");
  const [touched, setTouched] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);

  // Secrets this attempt already created (key -> id and value), so a retry after a partial failure continues with the rest,
  // and a changed username updates the secret this attempt made instead of colliding with it.
  const created = useRef(new Map<string, { id: string; value: string }>());
  // A secret with one of these names was already in the project before this attempt.
  const [existsAlready, setExistsAlready] = useState(false);

  const stripped = typedUrl(url);
  const invalid = touched && url.trim() !== "" && !stripped;

  // Continue must not move on with an address that is not used: setup would silently keep the previous one.
  const urlInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!canContinue) return;
    canContinue.current = () => {
      if (url.trim() === "" || stripped) return true;
      setTouched(true);
      urlInput.current?.focus();
      return false;
    };
    return () => {
      canContinue.current = null;
    };
  }, [canContinue, url, stripped]);

  const commitUrl = (value: string) => {
    setUrl(value);
    const next = typedUrl(value);
    if (value.trim() === "" || next) patchDraft((d) => ({ ...d, app: { ...d.app, url: next ?? undefined } }));
  };

  // Saved immediately as project secrets (D8); the draft keeps only the name of the password secret.
  const saveAccount = async () => {
    setSaving(true);
    setAccountError(null);
    setExistsAlready(false);
    try {
      // The variables route also refuses a switched project (expected-project header); this covers the rest.
      const changed = await checkSetupProject(response.projectId);
      if (changed) {
        setAccountError(changed);
        return;
      }
      const pairs: Array<[string, string, string]> = [
        [TEST_ACCOUNT_USER, username, "Setup test account username"],
        [TEST_ACCOUNT_PASSWORD, password, "Setup test account password"],
      ];
      let collided = false;
      for (const [key, value, description] of pairs) {
        const own = created.current.get(key);
        if (own?.value === value) continue;
        if (own) {
          const updated = await fetchJson(`/api/variables/${own.id}`, { method: "PUT", body: { value }, headers: { [PROJECT_HEADER]: response.projectId } });
          if (!updated.ok) return setAccountError(responseError(updated.data, "Could not save the test account"));
          own.value = value;
          continue;
        }
        const res = await postJson<{ id?: string }>("/api/variables", { key, value, isSecret: true, description }, response.projectId);
        if (res.status === 409) {
          collided = true; // never overwrite a secret that was not made here
          continue;
        }
        if (!res.ok || !res.data.id) return setAccountError(responseError(res.data, "Could not save the test account"));
        created.current.set(key, { id: res.data.id, value });
      }
      if (collided) {
        setExistsAlready(true);
        setAccountError(`A secret named ${TEST_ACCOUNT_USER} or ${TEST_ACCOUNT_PASSWORD} already exists. Use it as it is, or change it in Variables.`);
        return;
      }
      patchDraft((d) => ({ ...d, app: { ...d.app, testAccountSecret: TEST_ACCOUNT_PASSWORD } }));
      setUsername("");
      setPassword("");
    } catch {
      setAccountError("Could not save the test account. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  };

  const savedSecret = draft.app?.testAccountSecret;

  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="setup-app-url">App URL</Label>
        <Input
          ref={urlInput}
          id="setup-app-url"
          type="url"
          inputMode="url"
          placeholder="https://app.example.com"
          maxLength={SETUP_LIMITS.maxUrlChars}
          value={url}
          disabled={readOnly}
          aria-invalid={invalid}
          aria-describedby="setup-app-url-help"
          onChange={(event) => commitUrl(event.target.value)}
          onBlur={() => {
            setTouched(true);
            if (stripped && BARE_HOST.test(url.trim())) setUrl(stripped);
          }}
        />
        <p id="setup-app-url-help" className={invalid ? "text-xs text-failure" : "text-xs text-muted-foreground"}>
          {invalid
            ? `Enter a full http or https address. Until then, setup keeps ${draft.app?.url ? draft.app.url : "no address"}.`
            : "The next steps suggest monitors for this address. Query strings are not stored."}
        </p>
      </div>

      <ScanPanel projectId={response.projectId} url={stripped} disabled={readOnly || invalid} onResult={(result, scanned) => { setScan(result); patchDraft((d) => ({ ...d, app: { ...d.app, scannedUrl: scanned } })); }} initial={scan} initialUrl={draft.app?.scannedUrl} />
      </div>

      <fieldset className="space-y-3 rounded-xl border p-4" disabled={readOnly}>
        <legend className="px-1 text-sm font-semibold">
          Test account <span className="font-normal text-muted-foreground">(optional)</span>
        </legend>
        {savedSecret ? (
          <Alert variant="success">
            Saved as the project secrets <code className="font-mono text-xs">{TEST_ACCOUNT_USER}</code> and{" "}
            <code className="font-mono text-xs">{savedSecret}</code>. Manage them in Variables.
          </Alert>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              Use a dedicated test account, not a real customer or admin. It is saved encrypted as a project secret right away, never in the setup draft.
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="setup-test-user">Username</Label>
                <Input id="setup-test-user" autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="setup-test-pass">Password</Label>
                <Input id="setup-test-pass" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
            </div>
            {accountError ? <Alert variant="error">{accountError}</Alert> : null}
            {existsAlready ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  patchDraft((d) => ({ ...d, app: { ...d.app, testAccountSecret: TEST_ACCOUNT_PASSWORD } }));
                  setAccountError(null);
                  setExistsAlready(false);
                }}
              >
                Use the existing secret
              </Button>
            ) : null}
            <Button type="button" variant="outline" size="sm" disabled={!username || !password || saving} onClick={saveAccount}>
              Save test account
            </Button>
          </>
        )}
      </fieldset>
    </div>
  );
}
