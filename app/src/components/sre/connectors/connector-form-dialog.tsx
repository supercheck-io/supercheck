"use client";

import { ConnectorTypeIcon } from "@/components/logo/connector-logos";
import { useState, useTransition, type FormEvent } from "react";
import { KeyRound, Loader2, Network, PlugZap, ShieldAlert, ShieldCheck } from "lucide-react";
import { toast } from "sonner";

import {
  createSreConnector,
  type SreConnectorListItem,
  type SreConnectorSetupOptions,
} from "@/actions/sre-connectors";
import { useDiscardDialog } from "@/components/on-call/use-discard-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  FormSheet,
  FormSheetBody,
  FormSheetContent,
  FormSheetDescription,
  FormSheetFooter,
  FormSheetForm,
  FormSheetHeader,
  FormSheetTitle,
} from "@/components/ui/form-sheet";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useOpenedProjectId } from "@/hooks/use-project-context";
import {
  connectorRequiresEndpoint,
  isPrivateAgentConnectorType,
} from "@/lib/sre/connectors/connector-capabilities";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TableBadge } from "@/components/ui/table-badge";
import { SRE_CONNECTOR_CATALOG } from "./connector-catalog";
import { getConnectorQueryGuide } from "./connector-query-guides";
import {
  buildProviderCredentialValue,
  getProviderCredentialFields,
} from "./provider-credential-fields";
import { ProviderCredentialInputs } from "./provider-credential-inputs";

type ConnectorFormDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  setupOptions: SreConnectorSetupOptions;
  onSaved: (connector: SreConnectorListItem) => void;
};

type ConnectorType = Parameters<typeof createSreConnector>[0]["type"];
type CredentialType = NonNullable<
  Parameters<typeof createSreConnector>[0]["credential"]
>["credentialType"];

const connectorTypeOptions = SRE_CONNECTOR_CATALOG.filter(
  (option) => option.addable,
);

const credentialTypeOptions: Array<{ value: CredentialType; label: string }> = [
  { value: "api_key", label: "API key" },
  { value: "bearer_token", label: "Bearer token" },
  { value: "service_account", label: "Service account" },
  { value: "oauth_token", label: "OAuth token" },
];

const apiKeyOnlyConnectorTypes = new Set<ConnectorType>([
  "gitlab",
  "pagerduty",
]);

type FieldErrors = Record<string, string[] | undefined>;

function firstError(fieldErrors: FieldErrors | undefined, field: string) {
  return fieldErrors?.[field]?.[0] ?? null;
}

export function ConnectorFormDialog({
  open,
  onOpenChange,
  setupOptions,
  onSaved,
}: ConnectorFormDialogProps) {
  const [isPending, startTransition] = useTransition();
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>();
  const [name, setName] = useState("");
  const [type, setType] = useState<ConnectorType>("github");
  // No source is preselected: the endpoint and credential fields follow the type the user picks.
  const [typeChosen, setTypeChosen] = useState(false);
  const [endpointUrl, setEndpointUrl] = useState("");
  const openedProjectId = useOpenedProjectId();
  const [riskLevel, setRiskLevel] = useState<
    "low" | "medium" | "high" | "critical"
  >("low");
  const [executionMode, setExecutionMode] = useState<
    "direct" | "private_agent"
  >("direct");
  const [privateAgentId, setPrivateAgentId] = useState<string | null>(null);
  const [selectedServiceIds, setSelectedServiceIds] = useState<string[]>([]);
  const [credentialType, setCredentialType] =
    useState<CredentialType>("api_key");
  const [credentialValue, setCredentialValue] = useState("");
  const [awsAccessKeyId, setAwsAccessKeyId] = useState("");
  const [awsSecretAccessKey, setAwsSecretAccessKey] = useState("");
  const [awsSessionToken, setAwsSessionToken] = useState("");
  const [datadogApiKey, setDatadogApiKey] = useState("");
  const [datadogApplicationKey, setDatadogApplicationKey] = useState("");
  const [providerValues, setProviderValues] = useState<Record<string, string>>({});
  const providerFields = getProviderCredentialFields(type);
  const [atlassianEmail, setAtlassianEmail] = useState("");
  const [mcpHeaderName, setMcpHeaderName] = useState("");
  const values = JSON.stringify([
    name, typeChosen, type, endpointUrl, riskLevel, executionMode, privateAgentId, selectedServiceIds, credentialType, credentialValue,
    awsAccessKeyId, awsSecretAccessKey, awsSessionToken, datadogApiKey, datadogApplicationKey, providerValues, atlassianEmail, mcpHeaderName,
  ]);
  const [initialValues] = useState(values);
  const { close, dialog } = useDiscardDialog(open && values !== initialValues, "This integration", () => onOpenChange(false));
  const isMcp = type === "mcp";
  const isCloudWatch = type === "aws_cloudwatch";
  const isDatadog = type === "datadog";
  const isAtlassian = type === "jira" || type === "confluence";
  const isApiKeyOnly = apiKeyOnlyConnectorTypes.has(type);
  const visibleCredentialTypeOptions = isApiKeyOnly
    ? credentialTypeOptions.filter((option) => option.value === "api_key")
    : credentialTypeOptions;
  const supportsPrivateAgent = isPrivateAgentConnectorType(type);
  const selectedTypeOption = connectorTypeOptions.find(
    (option) => option.value === type,
  );
  const queryGuide = getConnectorQueryGuide(type);

  const toggleService = (serviceId: string) => {
    setSelectedServiceIds((current) =>
      current.includes(serviceId)
        ? current.filter((id) => id !== serviceId)
        : [...current, serviceId],
    );
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!typeChosen) return;

    const trimmedCredential = credentialValue.trim();
    const trimmedAwsAccessKeyId = awsAccessKeyId.trim();
    const trimmedAwsSecretAccessKey = awsSecretAccessKey.trim();
    const trimmedAwsSessionToken = awsSessionToken.trim();
    const trimmedDatadogApiKey = datadogApiKey.trim();
    const trimmedDatadogApplicationKey = datadogApplicationKey.trim();

    if (
      isDatadog &&
      Boolean(trimmedDatadogApiKey) !== Boolean(trimmedDatadogApplicationKey)
    ) {
      toast.error("Datadog requires both an API key and an application key");
      return;
    }

    if (isMcp && mcpHeaderName.trim() && !trimmedCredential) {
      toast.error("Enter the credential value for the custom header");
      return;
    }

    if (executionMode === "private_agent" && !privateAgentId) {
      toast.error("Select a Private Agent, or switch to direct execution");
      return;
    }

    const providerCredential = providerFields
      ? buildProviderCredentialValue(providerFields, providerValues)
      : null;
    if (providerCredential?.error) {
      const anyValue = Object.values(providerValues).some((v) => v.trim());
      if (anyValue) {
        toast.error(providerCredential.error);
        return;
      }
    }

    startTransition(async () => {
      const result = await createSreConnector({
        name,
        type,
        endpointUrl,
        riskLevel,
        privateAgentId:
          executionMode === "private_agent" ? privateAgentId : null,
        serviceIds: selectedServiceIds,
        defaultTimeWindowMinutes: 60,
        outputLimits: { maxRows: 100, maxBytes: 1_048_576, maxSeconds: 10 },
        credential:
          providerCredential?.value
            ? { credentialType: "api_key", value: providerCredential.value }
            : providerFields
              ? undefined
              : isCloudWatch && trimmedAwsAccessKeyId && trimmedAwsSecretAccessKey
            ? {
                credentialType: "api_key",
                value: {
                  apiKey: trimmedAwsAccessKeyId,
                  secret: trimmedAwsSecretAccessKey,
                  ...(trimmedAwsSessionToken
                    ? { sessionToken: trimmedAwsSessionToken }
                    : {}),
                },
              }
            : isDatadog && trimmedDatadogApiKey && trimmedDatadogApplicationKey
              ? {
                  credentialType: "api_key",
                  value: {
                    apiKey: trimmedDatadogApiKey,
                    applicationKey: trimmedDatadogApplicationKey,
                  },
                }
              : !isCloudWatch && !isDatadog && trimmedCredential
                ? {
                    credentialType,
                    value: {
                      secret: trimmedCredential,
                      ...(isAtlassian && atlassianEmail.trim()
                        ? { email: atlassianEmail.trim() }
                        : {}),
                      ...(isMcp && mcpHeaderName.trim()
                        ? { headerName: mcpHeaderName.trim() }
                        : {}),
                    },
                  }
                : undefined,
      }, openedProjectId).catch(() => ({ success: false as const, error: "Could not confirm that the integration was saved. Check the list before you try again.", fieldErrors: undefined }));

      if (!result.success) {
        setFieldErrors(result.fieldErrors);
        toast.error(result.error);
        return;
      }

      if (result.connector) {
        onSaved(result.connector);
      }

      toast.success(result.message);
      setCredentialValue("");
      setAtlassianEmail("");
      setAwsAccessKeyId("");
      setAwsSecretAccessKey("");
      setAwsSessionToken("");
      setDatadogApiKey("");
      setDatadogApplicationKey("");
      setProviderValues({});
      setMcpHeaderName("");
      onOpenChange(false);
    });
  };

  return (
    <FormSheet open={open} onOpenChange={(next) => !next && close()}>
      <FormSheetContent size="lg">
        <FormSheetHeader>
          <FormSheetTitle>Add integration</FormSheetTitle>
          <FormSheetDescription>
            Connect a read-only evidence source. Credentials stay encrypted and
            are never included in AI prompts or responses.
          </FormSheetDescription>
        </FormSheetHeader>

        <FormSheetForm onSubmit={handleSubmit}>
          <FormSheetBody>
            <div className="grid gap-6">
              <section className="space-y-5">
                <div className="flex items-start gap-3">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary/10 text-sm font-semibold text-primary">
                    1
                  </span>
                  <div>
                    <div className="flex items-center gap-2 text-sm font-semibold">
                      <PlugZap className="h-4 w-4 text-muted-foreground" />
                      Connection
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Choose the source, ownership label, and network path.
                    </p>
                  </div>
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <Label htmlFor="connector-type">Integration type</Label>
                    <Select
                      value={typeChosen ? type : ""}
                      onValueChange={(value) => {
                        const nextType = value as ConnectorType;
                        setTypeChosen(true);
                        setType(nextType);
                        setProviderValues({});
                        if (getProviderCredentialFields(nextType)) {
                          setEndpointUrl("");
                        }
                        if (apiKeyOnlyConnectorTypes.has(nextType)) {
                          setCredentialType("api_key");
                        }
                        if (!isPrivateAgentConnectorType(nextType)) {
                          setExecutionMode("direct");
                          setPrivateAgentId(null);
                        }
                        // MCP servers are only reachable through a Private Agent.
                        if (nextType === "mcp") setExecutionMode("private_agent");
                      }}
                    >
                      <SelectTrigger id="connector-type" className="w-full">
                        <SelectValue placeholder="Choose a source" />
                      </SelectTrigger>
                      <SelectContent>
                        {connectorTypeOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            <ConnectorTypeIcon
                              type={option.value}
                              className="h-4 w-4 text-foreground"
                            />
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {typeChosen && (
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <p className="min-w-0 flex-1 text-xs text-muted-foreground">
                        {selectedTypeOption?.description}
                      </p>
                      <TableBadge
                        tone="success"
                        compact
                        className="shrink-0"
                      >
                        {isMcp ? "Agent tools" : "Live search"}
                      </TableBadge>
                    </div>
                    )}
                  </div>

                  <div className="flex min-w-0 flex-col gap-1.5">
                    <Label htmlFor="connector-name">Title *</Label>
                    <Input
                      id="connector-name"
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      placeholder={`Production ${typeChosen ? (selectedTypeOption?.label ?? "integration") : "integration"}`}
                      aria-invalid={Boolean(firstError(fieldErrors, "name"))}
                    />
                    <p className="text-xs text-muted-foreground">
                      Shown in evidence citations.
                    </p>
                    {firstError(fieldErrors, "name") && (
                      <p className="text-xs text-destructive">
                        {firstError(fieldErrors, "name")}
                      </p>
                    )}
                  </div>

                  <div className="flex min-w-0 flex-col gap-1.5">
                    <Label htmlFor="connector-risk">Risk level</Label>
                    <Select
                      value={riskLevel}
                      onValueChange={(value) =>
                        setRiskLevel(value as typeof riskLevel)
                      }
                    >
                      <SelectTrigger id="connector-risk" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="low">Low</SelectItem>
                        <SelectItem value="medium">Medium</SelectItem>
                        <SelectItem value="high">High</SelectItem>
                        <SelectItem value="critical">Critical</SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">
                      Sensitivity of the evidence returned.
                    </p>
                  </div>

                  <div className="flex min-w-0 flex-col gap-1.5">
                    <Label htmlFor="connector-execution">Execution mode</Label>
                    <Select
                      value={executionMode}
                      onValueChange={(value) =>
                        setExecutionMode(value as typeof executionMode)
                      }
                    >
                      <SelectTrigger
                        id="connector-execution"
                        className="w-full"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="direct" disabled={isMcp}>
                          Direct
                        </SelectItem>
                        <SelectItem
                          value="private_agent"
                          disabled={
                            setupOptions.privateAgents.length === 0 ||
                            !supportsPrivateAgent
                          }
                        >
                          Private Agent
                        </SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">
                      {isMcp
                        ? "MCP servers in your network are reached only through a Private Agent."
                        : supportsPrivateAgent
                        ? "Direct for public APIs, Private Agent for internal services."
                        : `${selectedTypeOption?.label ?? "This integration"} currently supports direct execution only.`}
                    </p>
                  </div>

                  {executionMode === "private_agent" && (
                    <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                      <Label htmlFor="private-agent">Private Agent</Label>
                      <Select
                        value={privateAgentId ?? undefined}
                        onValueChange={setPrivateAgentId}
                      >
                        <SelectTrigger id="private-agent" className="w-full">
                          <SelectValue placeholder="Select an agent" />
                        </SelectTrigger>
                        <SelectContent>
                          {setupOptions.privateAgents.map((agent) => (
                            <SelectItem key={agent.id} value={agent.id}>
                              {agent.name} ({agent.status})
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                </div>
              </section>

              {typeChosen ? (
              <>
              <section className="space-y-5 border-t pt-6">
                <div className="flex items-start gap-3">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary/10 text-sm font-semibold text-primary">
                    2
                  </span>
                  <div>
                    <div className="flex items-center gap-2 text-sm font-semibold">
                      <KeyRound className="h-4 w-4 text-muted-foreground" />
                      Endpoint and read-only access
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Endpoint and least-privilege credential for queries.
                    </p>
                  </div>
                </div>

                <div className="grid gap-4 sm:grid-cols-2">
                  {!providerFields && (
<div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                    <Label htmlFor="connector-endpoint">{connectorRequiresEndpoint(type) ? "Endpoint URL *" : "Endpoint URL (optional)"}</Label>
                    <Input
                      id="connector-endpoint"
                      value={endpointUrl}
                      onChange={(event) => setEndpointUrl(event.target.value)}
                      placeholder={queryGuide.endpointPlaceholder}
                      aria-invalid={Boolean(
                        firstError(fieldErrors, "endpointUrl"),
                      )}
                    />
                    {firstError(fieldErrors, "endpointUrl") ? (
                      <p className="text-xs text-destructive">
                        {firstError(fieldErrors, "endpointUrl")}
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        Must be reachable from the selected execution mode.
                      </p>
                    )}
                    {endpointUrl &&
                      /^(https?:\/\/)?(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+|.*\.svc|.*\.local)(:\d+)?(\/.*)?$/.test(
                        endpointUrl,
                      ) &&
                      executionMode === "direct" && (
                        <div className="mt-1 flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-700 dark:text-amber-300">
                          <Network className="h-4 w-4 shrink-0" />
                          <p>
                            This appears to be an internal address. Select
                            Private Agent so Supercheck can reach it without
                            exposing the service publicly.
                          </p>
                        </div>
                      )}
                    {executionMode === "private_agent" &&
                      /^http:\/\//i.test(endpointUrl.trim()) && (
                        <div
                          role="status"
                          className="mt-1 flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 p-2.5 text-xs text-warning"
                        >
                          <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                          <p>
                            This endpoint uses plain HTTP, so the Private Agent
                            sends the credential and query results to it
                            unencrypted. Use https:// if the service supports
                            it.
                          </p>
                        </div>
                      )}
                  </div>
)}

{providerFields ? (
                    <>
                      <ProviderCredentialInputs
                        idPrefix="connector-credential"
                        fields={providerFields}
                        values={providerValues}
                        onChange={(key, value) =>
                          setProviderValues((current) => ({
                            ...current,
                            [key]: value,
                          }))
                        }
                      />
                      <p className="text-xs text-muted-foreground sm:col-span-2">
                        {queryGuide.credentialHint}
                      </p>
                    </>
                  ) : isCloudWatch ? (
                    <>
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <Label htmlFor="aws-access-key-id">
                          AWS access key ID
                        </Label>
                        <Input
                          id="aws-access-key-id"
                          value={awsAccessKeyId}
                          onChange={(event) =>
                            setAwsAccessKeyId(event.target.value)
                          }
                          type="password"
                          autoComplete="new-password"
                          placeholder="AKIA..."
                        />
                      </div>
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <Label htmlFor="aws-secret-access-key">
                          AWS secret access key
                        </Label>
                        <Input
                          id="aws-secret-access-key"
                          value={awsSecretAccessKey}
                          onChange={(event) =>
                            setAwsSecretAccessKey(event.target.value)
                          }
                          type="password"
                          autoComplete="new-password"
                          placeholder="Paste read-only secret"
                        />
                      </div>
                      <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                        <Label htmlFor="aws-session-token">
                          AWS session token
                        </Label>
                        <Input
                          id="aws-session-token"
                          value={awsSessionToken}
                          onChange={(event) =>
                            setAwsSessionToken(event.target.value)
                          }
                          type="password"
                          autoComplete="new-password"
                          placeholder="Optional STS token"
                        />
                        <p className="text-xs text-muted-foreground">
                          {queryGuide.credentialHint}
                        </p>
                      </div>
                    </>
                  ) : isDatadog ? (
                    <>
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <Label htmlFor="datadog-api-key">Datadog API key</Label>
                        <Input
                          id="datadog-api-key"
                          value={datadogApiKey}
                          onChange={(event) =>
                            setDatadogApiKey(event.target.value)
                          }
                          type="password"
                          autoComplete="new-password"
                          placeholder="DD API key"
                        />
                      </div>
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <Label htmlFor="datadog-application-key">
                          Datadog application key
                        </Label>
                        <Input
                          id="datadog-application-key"
                          value={datadogApplicationKey}
                          onChange={(event) =>
                            setDatadogApplicationKey(event.target.value)
                          }
                          type="password"
                          autoComplete="new-password"
                          placeholder="DD application key"
                        />
                      </div>
                      <p className="text-xs text-muted-foreground sm:col-span-2">
                        {queryGuide.credentialHint}
                      </p>
                    </>
                  ) : (
                    <>
                      {isAtlassian && (
                        <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                          <Label htmlFor="atlassian-email">Account email</Label>
                          <Input
                            id="atlassian-email"
                            value={atlassianEmail}
                            onChange={(event) => setAtlassianEmail(event.target.value)}
                            type="email"
                            autoComplete="off"
                            placeholder="Atlassian Cloud only; leave empty for a Data Center token"
                          />
                        </div>
                      )}
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <Label htmlFor="credential-type">Credential type</Label>
                        <Select
                          value={credentialType}
                          onValueChange={(value) =>
                            setCredentialType(value as CredentialType)
                          }
                        >
                          <SelectTrigger
                            id="credential-type"
                            className="w-full"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {visibleCredentialTypeOptions.map((option) => (
                              <SelectItem
                                key={option.value}
                                value={option.value}
                              >
                                {option.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="flex min-w-0 flex-col gap-1.5">
                        <Label htmlFor="credential-value">
                          Credential value
                        </Label>
                        <Input
                          id="credential-value"
                          value={credentialValue}
                          onChange={(event) =>
                            setCredentialValue(event.target.value)
                          }
                          type="password"
                          autoComplete="new-password"
                          placeholder="Paste read-only credential"
                        />
                      </div>
                      {isMcp && (
                        <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                          <Label htmlFor="mcp-header-name">
                            Header name (optional)
                          </Label>
                          <Input
                            id="mcp-header-name"
                            value={mcpHeaderName}
                            onChange={(event) =>
                              setMcpHeaderName(event.target.value)
                            }
                            placeholder="X-Api-Key (defaults to Authorization: Bearer)"
                          />
                        </div>
                      )}
                      <p className="text-xs text-muted-foreground sm:col-span-2">
                        {queryGuide.credentialHint}
                      </p>
                    </>
                  )}
                </div>
              </section>

              <section className="space-y-4 border-t pt-6">
                <div className="flex items-start gap-3">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary/10 text-sm font-semibold text-primary">
                    3
                  </span>
                  <div>
                    <p className="text-sm font-semibold">Service scope</p>
                    <p className="text-xs text-muted-foreground">
                      Optional. Leave empty only for organization-wide access.
                    </p>
                  </div>
                </div>

                {setupOptions.services.length === 0 ? (
                  <div className="rounded-md border border-dashed px-3 py-3 text-sm text-muted-foreground">
                    No active services are available. Add a service before
                    applying integration scope.
                  </div>
                ) : (
                  <div className="grid gap-1 rounded-md border bg-muted/10 p-2 sm:grid-cols-2">
                    {setupOptions.services.map((service) => (
                      <label
                        key={service.id}
                        className="flex min-w-0 cursor-pointer items-start gap-2 rounded-md p-2.5 transition-colors hover:bg-muted/60"
                      >
                        <Checkbox
                          checked={selectedServiceIds.includes(service.id)}
                          onCheckedChange={() => toggleService(service.id)}
                          aria-label={`Scope integration to ${service.name}`}
                        />
                        <span className="flex min-w-0 flex-col gap-0.5 text-sm">
                          <span className="truncate font-medium">
                            {service.name}
                          </span>
                          <span className="truncate text-xs text-muted-foreground">
                            {[service.environment, service.ownerTeam]
                              .filter(Boolean)
                              .join(" · ") || "No metadata"}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </section>
              </>
              ) : (
                <p className="border-t pt-6 text-sm text-muted-foreground">
                  Choose an integration type to see its endpoint and credential fields.
                </p>
              )}
            </div>
          </FormSheetBody>

          <FormSheetFooter className="flex-col gap-3 sm:justify-between">
            <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
              <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span>
                Read-only, bounded, service-scoped, redacted, and audited.
              </span>
            </div>
            <div className="flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row">
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
                disabled={isPending}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={isPending || !typeChosen}>
                {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Add integration
              </Button>
            </div>
          </FormSheetFooter>
        </FormSheetForm>
        {dialog}
      </FormSheetContent>
    </FormSheet>
  );
}
