"use client";

import { useState, useTransition, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import {
  rotateSreConnectorCredential,
  type SreConnectorListItem,
} from "@/actions/sre-connectors";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  buildProviderCredentialValue,
  getProviderCredentialFields,
} from "./provider-credential-fields";
import { ProviderCredentialInputs } from "./provider-credential-inputs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type ConnectorCredentialDialogProps = {
  connector: SreConnectorListItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (connector: SreConnectorListItem) => void;
};

type CredentialType = NonNullable<
  Parameters<typeof rotateSreConnectorCredential>[0]
>["credentialType"];

const credentialTypeOptions: Array<{ value: CredentialType; label: string }> = [
  { value: "api_key", label: "API key" },
  { value: "bearer_token", label: "Bearer token" },
  { value: "service_account", label: "Service account" },
  { value: "oauth_token", label: "OAuth token" },
];

const apiKeyOnlyConnectorTypes = new Set(["gitlab", "pagerduty"]);

export function ConnectorCredentialDialog({
  connector,
  open,
  onOpenChange,
  onSaved,
}: ConnectorCredentialDialogProps) {
  const [isPending, startTransition] = useTransition();
  const [credentialType, setCredentialType] =
    useState<CredentialType>("api_key");
  const [credentialValue, setCredentialValue] = useState("");
  const [awsAccessKeyId, setAwsAccessKeyId] = useState("");
  const [awsSecretAccessKey, setAwsSecretAccessKey] = useState("");
  const [awsSessionToken, setAwsSessionToken] = useState("");
  const [datadogApiKey, setDatadogApiKey] = useState("");
  const [datadogApplicationKey, setDatadogApplicationKey] = useState("");
  const [atlassianEmail, setAtlassianEmail] = useState("");
  const [mcpEndpointUrl, setMcpEndpointUrl] = useState("");
  const [providerValues, setProviderValues] = useState<Record<string, string>>({});
  const providerFields = getProviderCredentialFields(connector.type);
  const isCloudWatch = connector.type === "aws_cloudwatch";
  const isDatadog = connector.type === "datadog";
  const isAtlassian =
    connector.type === "jira" || connector.type === "confluence";
  const visibleCredentialTypeOptions = apiKeyOnlyConnectorTypes.has(
    connector.type,
  )
    ? credentialTypeOptions.filter((option) => option.value === "api_key")
    : credentialTypeOptions;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedCredential = credentialValue.trim();
    const trimmedAwsAccessKeyId = awsAccessKeyId.trim();
    const trimmedAwsSecretAccessKey = awsSecretAccessKey.trim();
    const trimmedAwsSessionToken = awsSessionToken.trim();
    const trimmedDatadogApiKey = datadogApiKey.trim();
    const trimmedDatadogApplicationKey = datadogApplicationKey.trim();

    if (
      isCloudWatch &&
      (!trimmedAwsAccessKeyId || !trimmedAwsSecretAccessKey)
    ) {
      toast.error("AWS access key ID and secret access key are required");
      return;
    }

    if (
      isDatadog &&
      (!trimmedDatadogApiKey || !trimmedDatadogApplicationKey)
    ) {
      toast.error("Datadog requires both an API key and an application key");
      return;
    }

    const providerCredential = providerFields
      ? buildProviderCredentialValue(providerFields, providerValues)
      : null;
    if (providerCredential?.error) {
      toast.error(providerCredential.error);
      return;
    }

    if (!providerFields && !isCloudWatch && !isDatadog && !trimmedCredential) {
      toast.error("Credential value is required");
      return;
    }

    startTransition(async () => {
      const result = await rotateSreConnectorCredential({
        id: connector.id,
        ...(connector.type === "mcp" && mcpEndpointUrl.trim() ? { endpointUrl: mcpEndpointUrl.trim() } : {}),
        credentialType:
          providerFields || isCloudWatch || isDatadog
            ? "api_key"
            : credentialType,
        value: providerCredential?.value
          ? providerCredential.value
          : isCloudWatch
          ? {
              apiKey: trimmedAwsAccessKeyId,
              secret: trimmedAwsSecretAccessKey,
              ...(trimmedAwsSessionToken
                ? { sessionToken: trimmedAwsSessionToken }
                : {}),
            }
          : isDatadog
            ? {
                apiKey: trimmedDatadogApiKey,
                applicationKey: trimmedDatadogApplicationKey,
              }
            : {
                secret: trimmedCredential,
                // Bearer means the standard Authorization header: do not keep an earlier custom one.
                ...(connector.type === "mcp" && credentialType === "bearer_token" ? { headerName: "" } : {}),
                ...(isAtlassian && atlassianEmail.trim()
                  ? { email: atlassianEmail.trim() }
                  : {}),
              },
      }).catch(() => ({ success: false as const, error: "Could not save the credential. Try again." }));

      if (!result.success) {
        toast.error(result.error);
        return;
      }

      if (result.connector) {
        onSaved(result.connector);
      }

      setCredentialValue("");
    setAtlassianEmail("");
      setAwsAccessKeyId("");
      setAwsSecretAccessKey("");
      setAwsSessionToken("");
      setDatadogApiKey("");
      setDatadogApplicationKey("");
      setProviderValues({});
      setMcpEndpointUrl("");
      toast.success(result.message);
      onOpenChange(false);
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100svh-1rem)] w-[calc(100vw-1rem)] max-w-2xl gap-3 overflow-y-auto p-5 sm:w-full">
        <DialogHeader>
          <DialogTitle>Rotate integration credential</DialogTitle>
          <DialogDescription>
            Replace the encrypted credential for {connector.name}. The new
            secret is never returned after saving.
          </DialogDescription>
        </DialogHeader>

        <form className="space-y-4" onSubmit={handleSubmit}>
          {providerFields ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <ProviderCredentialInputs
                idPrefix="rotate-credential"
                fields={providerFields}
                values={providerValues}
                onChange={(key, value) =>
                  setProviderValues((current) => ({ ...current, [key]: value }))
                }
              />
            </div>
          ) : isCloudWatch ? (
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="rotate-aws-access-key-id">
                  AWS access key ID *
                </Label>
                <Input
                  id="rotate-aws-access-key-id"
                  value={awsAccessKeyId}
                  onChange={(event) => setAwsAccessKeyId(event.target.value)}
                  type="password"
                  autoComplete="new-password"
                  placeholder="AKIA..."
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="rotate-aws-secret-access-key">
                  AWS secret access key *
                </Label>
                <Input
                  id="rotate-aws-secret-access-key"
                  value={awsSecretAccessKey}
                  onChange={(event) =>
                    setAwsSecretAccessKey(event.target.value)
                  }
                  type="password"
                  autoComplete="new-password"
                  placeholder="Paste read-only secret"
                />
              </div>
              <div className="space-y-1.5 md:col-span-2">
                <Label htmlFor="rotate-aws-session-token">
                  AWS session token
                </Label>
                <Input
                  id="rotate-aws-session-token"
                  value={awsSessionToken}
                  onChange={(event) => setAwsSessionToken(event.target.value)}
                  type="password"
                  autoComplete="new-password"
                  placeholder="Optional STS session token"
                />
              </div>
            </div>
          ) : isDatadog ? (
            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="rotate-datadog-api-key">
                  Datadog API key *
                </Label>
                <Input
                  id="rotate-datadog-api-key"
                  value={datadogApiKey}
                  onChange={(event) => setDatadogApiKey(event.target.value)}
                  type="password"
                  autoComplete="new-password"
                  placeholder="DD API key"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="rotate-datadog-application-key">
                  Datadog application key *
                </Label>
                <Input
                  id="rotate-datadog-application-key"
                  value={datadogApplicationKey}
                  onChange={(event) =>
                    setDatadogApplicationKey(event.target.value)
                  }
                  type="password"
                  autoComplete="new-password"
                  placeholder="DD application key"
                />
              </div>
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {isAtlassian && (
                <div className="space-y-1.5 md:col-span-2">
                  <Label htmlFor="rotate-atlassian-email">Account email</Label>
                  <Input
                    id="rotate-atlassian-email"
                    value={atlassianEmail}
                    onChange={(event) => setAtlassianEmail(event.target.value)}
                    type="email"
                    autoComplete="off"
                    placeholder="Atlassian Cloud only; leave empty for a Data Center token"
                  />
                </div>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="rotate-credential-type">Credential type</Label>
                <Select
                  value={credentialType}
                  onValueChange={(value) =>
                    setCredentialType(value as CredentialType)
                  }
                >
                  <SelectTrigger id="rotate-credential-type">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {visibleCredentialTypeOptions.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="rotate-credential-value">
                  Credential value *
                </Label>
                <Input
                  id="rotate-credential-value"
                  value={credentialValue}
                  onChange={(event) => setCredentialValue(event.target.value)}
                  type="password"
                  autoComplete="new-password"
                  placeholder="Paste read-only credential"
                />
              </div>
            </div>
          )}

          {connector.type === "mcp" && (
            <div className="space-y-1.5">
              <Label htmlFor="rotate-mcp-endpoint">Endpoint URL (only if it carries a key)</Label>
              <Input
                id="rotate-mcp-endpoint"
                value={mcpEndpointUrl}
                onChange={(event) => setMcpEndpointUrl(event.target.value)}
                type="password"
                autoComplete="off"
                placeholder="Leave empty to keep the stored URL"
              />
            </div>
          )}

          {providerFields && (
            <p className="text-xs text-muted-foreground">
              Rotation replaces the whole credential. Re-enter every field,
              including optional ones such as the region or workspace ID.
            </p>
          )}

          <div className="rounded-lg border bg-muted/30 p-3 text-sm text-muted-foreground">
            Rotation resets validation status. Validate the integration after
            saving to confirm reachability.
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={isPending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={isPending}>
              {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Rotate credential
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
