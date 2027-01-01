"use client";

import { useRef, useState, useTransition } from "react";
import { formatDistanceToNow } from "date-fns";
import { formatTimestamp } from "@/lib/date-utils";
import {
  Cable,
  ChevronDown,
  ExternalLink,
  FileSearch,
  Loader2,
  Plus,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";

import {
  createSreIntegrationBinding,
  disableSreIntegrationBinding,
  type SreIntegrationBindingListItem,
  type SreIntegrationBindingSetupOptions,
} from "@/actions/sre-integration-bindings";
import {
  deleteSreConnector,
  disableSreConnector,
  getPrivateAgentConnectorJobResult,
  searchSreConnectorEvidence,
  validateSreConnector,
  type SreConnectorListItem,
  type SreConnectorSearchResult,
  type SrePrivateAgentJobResult,
  type SreConnectorSetupOptions,
} from "@/actions/sre-connectors";
import type { SreOnboardingStatus } from "@/actions/sre-onboarding";
import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { ConnectorCredentialDialog } from "@/components/sre/connectors/connector-credential-dialog";
import { ConnectorFormDialog } from "@/components/sre/connectors/connector-form-dialog";
import { ConnectorProjectSwitch } from "@/components/sre/connectors/connector-project-switch";
import { McpToolsDialog } from "@/components/sre/connectors/mcp-tools-dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { TableBadge } from "@/components/ui/table-badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { DataTable } from "@/components/sre/data-table/data-table";
import { columns as contextLinkColumns } from "@/components/sre/data-table/context-links/columns";
import { columns } from "@/components/sre/data-table/connectors/columns";
import { ConnectorsToolbar } from "@/components/sre/data-table/connectors/toolbar";
import { canBindIntegrationToConnector } from "@/lib/sre/integration-bindings";
import { cn } from "@/lib/utils";
import { getConnectorQueryBuilder } from "./connector-query-builders";
import { getConnectorQueryGuide, getServiceQuery } from "./connector-query-guides";
import { SreSetupGuideDialog } from "@/components/sre/onboarding/sre-setup-guide-dialog";

type ConnectorAdminViewProps = {
  initialConnectors: SreConnectorListItem[];
  setupOptions: SreConnectorSetupOptions;
  initialBindings: SreIntegrationBindingListItem[];
  bindingSetupOptions: SreIntegrationBindingSetupOptions;
  loadError: string | null;
  setupStatus?: SreOnboardingStatus | null;
  onSetupChanged?: () => void;
  /** Opens the saved queries dialog owned by the page. */
  onOpenSavedQueries?: () => void;
};

const statusClasses: Record<SreConnectorListItem["status"], string> = {
  configured:
    "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-300",
  valid:
    "border-success/30 bg-success/10 text-success",
  unreachable:
    "border-warning/30 bg-warning/10 text-warning",
  missing_credentials:
    "border-warning/30 bg-warning/10 text-warning",
  disabled:
    "border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300",
};

const jobStatusClasses: Record<
  NonNullable<SreConnectorListItem["latestPrivateAgentJob"]>["status"],
  string
> = {
  queued:
    "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-300",
  leased:
    "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-300",
  running:
    "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-300",
  completed:
    "border-success/30 bg-success/10 text-success",
  failed:
    "border-failure/30 bg-failure/10 text-failure",
  cancelled:
    "border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300",
  timed_out:
    "border-warning/30 bg-warning/10 text-warning",
};

const evidenceSearchConnectorTypes = new Set([
  "github",
  "kubernetes",
  "prometheus",
  "grafana",
  "sentry",
  "datadog",
  "loki",
  "elasticsearch",
  "tempo",
  "aws_cloudwatch",
  "jaeger",
  "newrelic",
  "splunk",
  "gcp_monitoring",
  "azure_monitor",
  "gitlab",
  "pagerduty",
  "jira",
  "confluence",
  "notion",
]);

const connectorSearchWindows = [
  { value: "15", label: "15 minutes" },
  { value: "60", label: "1 hour" },
  { value: "240", label: "4 hours" },
  { value: "1440", label: "24 hours" },
];

function formatConnectorType(value: string) {
  return value
    .replace(/_/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

/** Codes the app writes itself; an agent's own error is already a readable message. */
const JOB_ERRORS: Record<string, string> = {
  agent_disabled: "The Private Agent was disabled",
  connector_credential_expired: "The credential has expired. Rotate it and try again",
  connector_credential_unreadable: "The stored credential cannot be read. Enter it again",
  connector_disabled: "The integration was disabled",
  connector_reassigned: "The integration was moved to another Private Agent or project",
  mcp_result_unknown: "The Private Agent stopped before it reported the result",
  mcp_server_changed: "The server address changed while the query waited. Try again",
  mcp_tool_not_allowed: "The tool is not on the allowlist",
  queued_too_long: "No Private Agent picked up the query in time",
  result_too_large: "The result was too large",
  wait_abandoned: "The query was cancelled before a Private Agent picked it up",
};

const jobError = (code: string) => JOB_ERRORS[code] ?? code;

function formatJobSummary(
  job: NonNullable<SreConnectorListItem["latestPrivateAgentJob"]>,
) {
  if (job.status === "completed") {
    return `${job.evidenceCount} evidence item${job.evidenceCount === 1 ? "" : "s"}${job.truncated ? " (truncated)" : ""}`;
  }

  if (job.errorCode) {
    return jobError(job.errorCode);
  }

  return job.completedAt
    ? `Completed ${formatTimestamp(job.completedAt, { seconds: true })}`
    : `Queued ${formatTimestamp(job.createdAt, { seconds: true })}`;
}

function formatDateTime(value: string | Date | null) {
  if (!value) return "Not recorded";
  return formatTimestamp(value, { seconds: true });
}

function EvidenceRow({
  item,
}: {
  item: Extract<SreConnectorSearchResult, { success: true }>["evidence"][number];
}) {
  const [open, setOpen] = useState(false);
  const source = safeSourceLink(item.sourceUri);
  const observed = new Date(item.observedAt);
  const validTime = !Number.isNaN(observed.getTime());

  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flex w-full items-start gap-3 px-3 py-2 text-left hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span
          className="w-24 shrink-0 pt-0.5 text-xs text-muted-foreground"
          title={validTime ? formatTimestamp(observed, { seconds: true }) : undefined}
        >
          {validTime
            ? formatDistanceToNow(observed, { addSuffix: true })
            : "Unknown time"}
        </span>
        <TableBadge compact className="shrink-0">
          {item.evidenceType}
        </TableBadge>
        <span
          className={cn(
            "min-w-0 flex-1 break-words text-sm",
            !open && "line-clamp-2",
          )}
        >
          {item.title}
        </span>
      </button>
      {open && (
        <div className="space-y-2 border-t bg-muted/10 px-3 py-2 text-sm">
          <p className="whitespace-pre-wrap break-words">{item.summary}</p>
          <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <ExternalLink className="h-3 w-3 shrink-0" />
            {source.href ? (
              <a
                href={source.href}
                target="_blank"
                rel="noreferrer"
                className="truncate underline underline-offset-2"
              >
                {source.text}
              </a>
            ) : (
              <span className="truncate">{source.text}</span>
            )}
          </p>
          <p className="break-all font-mono text-xs text-muted-foreground">
            {item.resultHash}
          </p>
        </div>
      )}
    </li>
  );
}

const MAX_SEARCH_WINDOW_MINUTES = 1440;

/** Standard windows up to the connector limit, plus a non-standard limit; the server rejects more than 24 hours. */
function getSearchWindows(connectorMinutes: number) {
  const limit = Math.min(connectorMinutes, MAX_SEARCH_WINDOW_MINUTES);
  const windows = connectorSearchWindows.filter(
    (window) => Number(window.value) <= limit,
  );
  if (!windows.some((window) => Number(window.value) === limit)) {
    windows.push({ value: String(limit), label: `${limit} minutes` });
  }
  return windows.sort((a, b) => Number(a.value) - Number(b.value));
}

function safeSourceLink(sourceUri: string) {
  const text = sourceUri.split(/[?#]/)[0];
  try {
    const url = new URL(sourceUri);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { text, href: null };
    }
    // Signed URLs keep their secrets in the query or userinfo, so show and link only origin and path.
    const clean = `${url.origin}${url.pathname}`;
    return { text: clean, href: clean };
  } catch {
    return { text, href: null };
  }
}

function formatWindow(minutes: number) {
  if (minutes === 60) return "hour";
  return (
    connectorSearchWindows.find((window) => Number(window.value) === minutes)
      ?.label ?? `${minutes} minutes`
  );
}

function formatIntegrationKey(value: string) {
  return value
    .replace(/_/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

function supportsEvidenceSearch(connector: SreConnectorListItem) {
  return (
    connector.status !== "disabled" &&
    evidenceSearchConnectorTypes.has(connector.type)
  );
}

export function ConnectorAdminView({
  initialConnectors,
  setupOptions,
  initialBindings,
  bindingSetupOptions,
  loadError,
  setupStatus = null,
  onSetupChanged,
  onOpenSavedQueries,
}: ConnectorAdminViewProps) {
  const [connectors, setConnectors] = useState(initialConnectors);
  const [bindings, setBindings] = useState(initialBindings);
  const [search, setSearch] = useState("");
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [isSetupGuideOpen, setIsSetupGuideOpen] = useState(false);
  const [isBindingDialogOpen, setIsBindingDialogOpen] = useState(false);
  const [bindingProviderId, setBindingProviderId] = useState("");
  const [bindingConnectorId, setBindingConnectorId] = useState("");
  const [bindingServiceId, setBindingServiceId] = useState("all");
  const [disablingBinding, setDisablingBinding] =
    useState<SreIntegrationBindingListItem | null>(null);
  const [rotatingCredentialConnector, setRotatingCredentialConnector] =
    useState<SreConnectorListItem | null>(null);
  const [mcpToolsConnector, setMcpToolsConnector] =
    useState<SreConnectorListItem | null>(null);
  const [disablingConnector, setDisablingConnector] =
    useState<SreConnectorListItem | null>(null);
  const [deletingConnector, setDeletingConnector] =
    useState<SreConnectorListItem | null>(null);
  const [jobResult, setJobResult] = useState<
    Extract<SrePrivateAgentJobResult, { success: true }>["job"] | null
  >(null);
  const [searchConnector, setSearchConnector] =
    useState<SreConnectorListItem | null>(null);
  const [searchServiceId, setSearchServiceId] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFilters, setSearchFilters] = useState<Record<string, string>>(
    {},
  );
  const [queryBuilderValues, setQueryBuilderValues] = useState<
    Record<string, string>
  >({});
  const [isQueryGuideOpen, setIsQueryGuideOpen] = useState(false);
  const [isQueryBuilderOpen, setIsQueryBuilderOpen] = useState(false);
  const [searchTimeWindowMinutes, setSearchTimeWindowMinutes] = useState("60");
  const [searchedWindowMinutes, setSearchedWindowMinutes] = useState(60);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [isSearchQueryEdited, setIsSearchQueryEdited] = useState(false);
  const searchQueryInputRef = useRef<HTMLInputElement>(null);
  // Bumped on open and close so a slow search cannot update a different dialog.
  const searchGenerationRef = useRef(0);
  const [searchResult, setSearchResult] = useState<Extract<
    SreConnectorSearchResult,
    { success: true }
  > | null>(null);
  const [isDisabling, startDisableTransition] = useTransition();
  const [isSavingBinding, startBindingTransition] = useTransition();
  const [isValidating, startValidateTransition] = useTransition();
  const [isLoadingJobResult, startJobResultTransition] = useTransition();
  const [isSearchingConnector, startSearchTransition] = useTransition();

  const selectedBindingProvider =
    bindingSetupOptions.notificationProviders.find(
      (provider) => provider.id === bindingProviderId,
    );
  const selectedBindingConnector = connectors.find(
    (connector) => connector.id === bindingConnectorId,
  );
  const compatibleBindingConnectors = selectedBindingProvider
    ? bindingSetupOptions.connectors.filter((connector) =>
        canBindIntegrationToConnector(
          selectedBindingProvider.integrationKey,
          connector.type,
        ),
      )
    : bindingSetupOptions.connectors;
  const bindingServiceOptions = selectedBindingConnector?.scopedServiceIds
    .length
    ? bindingSetupOptions.services.filter((service) =>
        selectedBindingConnector.scopedServiceIds.includes(service.id),
      )
    : bindingSetupOptions.services;

  const handleSaved = (savedConnector: SreConnectorListItem) => {
    setConnectors((current) => {
      const exists = current.some(
        (connector) => connector.id === savedConnector.id,
      );
      if (exists) {
        return current.map((connector) =>
          connector.id === savedConnector.id ? savedConnector : connector,
        );
      }
      return [savedConnector, ...current];
    });
    onSetupChanged?.();
  };

  const handleSavedBinding = (savedBinding: SreIntegrationBindingListItem) => {
    setBindings((current) => {
      const exists = current.some((binding) => binding.id === savedBinding.id);
      if (exists) {
        return current.map((binding) =>
          binding.id === savedBinding.id ? savedBinding : binding,
        );
      }
      return [savedBinding, ...current];
    });
  };

  const submitBinding = () => {
    startBindingTransition(async () => {
      const result = await createSreIntegrationBinding({
        notificationProviderId: bindingProviderId,
        externalConnectorId: bindingConnectorId,
        serviceIds: bindingServiceId === "all" ? [] : [bindingServiceId],
        metadata: {},
      }).catch(() => ({ success: false as const, error: "Could not save the context link. Try again." }));

      if (!result.success) {
        toast.error(result.error);
        return;
      }

      if (result.binding) {
        handleSavedBinding(result.binding);
      }

      toast.success(result.message);
      setIsBindingDialogOpen(false);
      setBindingProviderId("");
      setBindingConnectorId("");
      setBindingServiceId("all");
    });
  };

  const confirmDisableBinding = () => {
    if (!disablingBinding) return;

    startBindingTransition(async () => {
      const result = await disableSreIntegrationBinding({
        id: disablingBinding.id,
      }).catch(() => ({ success: false as const, error: "Could not disable the context link. Try again." }));
      if (!result.success) {
        toast.error(result.error);
        return;
      }

      if (result.binding) {
        handleSavedBinding(result.binding);
      }

      toast.success(result.message);
      setDisablingBinding(null);
    });
  };

  const confirmDisable = () => {
    if (!disablingConnector) return;

    startDisableTransition(async () => {
      const result = await disableSreConnector({
        id: disablingConnector.id,
      }).catch(() => null);
      if (!result) {
        toast.error("Could not disable the integration. Try again.");
        return;
      }

      if (!result.success) {
        toast.error(result.error);
        return;
      }

      if (result.connector) {
        handleSaved(result.connector);
      }

      toast.success(result.message);
      setDisablingConnector(null);
    });
  };

  const confirmDelete = () => {
    if (!deletingConnector) return;

    startDisableTransition(async () => {
      const result = await deleteSreConnector({
        id: deletingConnector.id,
      }).catch(() => null);
      if (!result) {
        toast.error("Could not delete the integration. Try again.");
        return;
      }
      if (!result.success) {
        toast.error(result.error);
        return;
      }
      const deletedId = deletingConnector.id;
      setConnectors((current) => current.filter((connector) => connector.id !== deletedId));
      // Its alert links are deleted with it.
      setBindings((current) => current.filter((binding) => binding.externalConnector.id !== deletedId));
      onSetupChanged?.();
      toast.success(result.message);
      setDeletingConnector(null);
    });
  };

  const validateConnector = (connector: SreConnectorListItem) => {
    startValidateTransition(async () => {
      const result = await validateSreConnector({ id: connector.id }).catch(
        () => null,
      );
      if (!result) {
        toast.error("Could not validate the integration. Try again.");
        return;
      }

      if (!result.success) {
        toast.error(result.error);
        return;
      }

      if (result.connector) {
        handleSaved(result.connector);
      }

      if (result.connector?.lastValidationStatus === "valid") {
        toast.success(result.message);
      } else if (
        result.connector?.lastValidationStatus === "policy_blocked" &&
        result.connector.privateAgent
      ) {
        // A healthy Private Agent cannot be probed server-side; this is guidance, not a failure.
        toast.info(result.message);
      } else {
        toast.warning(result.message);
      }
    });
  };

  const servicesForConnector = (connector: SreConnectorListItem) => {
    if (connector.scopedServiceIds.length === 0) {
      return setupOptions.services;
    }

    return setupOptions.services.filter((service) =>
      connector.scopedServiceIds.includes(service.id),
    );
  };

  const openSearchDialog = (connector: SreConnectorListItem) => {
    if (!supportsEvidenceSearch(connector)) {
      toast.info(
        "Evidence search is not implemented for this integration type yet. Choose a supported live evidence integration.",
      );
      return;
    }

    const guide = getConnectorQueryGuide(connector.type);
    const availableServices = servicesForConnector(connector);
    const initialService = availableServices[0];
    const builder = getConnectorQueryBuilder(connector.type);
    const builderValues = builder?.defaults(initialService?.name) ?? {};
    searchGenerationRef.current += 1;
    setSearchConnector(connector);
    setSearchServiceId(initialService?.id ?? "");
    setSearchQuery(
      initialService
        ? getServiceQuery(
            connector.type,
            initialService.otelServiceName || initialService.name,
          )
        : (guide.examples[0]?.query ?? ""),
    );
    setIsSearchQueryEdited(false);
    setSearchError(null);
    setSearchFilters({});
    setQueryBuilderValues(builderValues);
    setIsQueryGuideOpen(false);
    setIsQueryBuilderOpen(false);
    setSearchTimeWindowMinutes(
      String(
        getSearchWindows(connector.defaultTimeWindowMinutes)
          .map((window) => Number(window.value))
          .filter((minutes) => minutes <= 60)
          .pop() ?? 60,
      ),
    );
    setSearchResult(null);
  };

  const updateSearchService = (serviceId: string) => {
    setSearchServiceId(serviceId);
    setSearchResult(null);
    setSearchError(null);
    if (!searchConnector) return;

    const builder = getConnectorQueryBuilder(searchConnector.type);
    const service = servicesForConnector(searchConnector).find(
      (candidate) => candidate.id === serviceId,
    );
    if (builder) {
      setQueryBuilderValues(builder.defaults(service?.name));
    }
    if (service && !isSearchQueryEdited) {
      setSearchQuery(
        getServiceQuery(
          searchConnector.type,
          service.otelServiceName || service.name,
        ),
      );
    }
  };

  const applyQueryBuilder = () => {
    if (!searchConnector) return;

    const builder = getConnectorQueryBuilder(searchConnector.type);
    if (!builder) return;

    const result = builder.build(queryBuilderValues);
    setSearchQuery(result.query);
    setIsSearchQueryEdited(true);
    setSearchFilters(result.filters ?? {});
    setSearchResult(null);
    setIsQueryBuilderOpen(false);
  };

  const submitConnectorSearch = (windowMinutes = Number(searchTimeWindowMinutes)) => {
    if (!searchConnector) return;

    const generation = searchGenerationRef.current;
    setSearchError(null);
    startSearchTransition(async () => {
      const result = await searchSreConnectorEvidence({
        id: searchConnector.id,
        serviceId: searchServiceId,
        query: searchQuery,
        timeWindowMinutes: windowMinutes,
        filters: searchFilters,
      }).catch(() => ({ success: false as const, error: "The search could not be sent. Check your connection and try again." }));

      if (generation !== searchGenerationRef.current) return;
      if (!result.success) {
        setSearchResult(null);
        setSearchError(result.error);
        return;
      }

      setSearchedWindowMinutes(windowMinutes);
      setSearchResult(result);
    });
  };

  const loadPrivateAgentJobResult = (jobId: string, closeSearch = false) => {
    startJobResultTransition(async () => {
      const result = await getPrivateAgentConnectorJobResult({
        jobId,
      }).catch(() => ({ success: false as const, error: "Could not load the result. Try again." }));
      if (!result.success) {
        toast.error(result.error);
        return;
      }

      if (closeSearch) setSearchConnector(null);
      setJobResult(result.job);
    });
  };

  const viewLatestJobResult = (connector: SreConnectorListItem) => {
    if (!connector.latestPrivateAgentJob) return;
    loadPrivateAgentJobResult(connector.latestPrivateAgentJob.id);
  };

  if (loadError) {
    return (
      <div className="space-y-4">
      <div className="flex justify-end empty:hidden"><ConnectorProjectSwitch /></div>
      <DashboardEmptyState
        className="min-h-[420px]"
        title="Integrations unavailable"
        description={loadError}
        icon={<Cable className="h-10 w-10" />}
      />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {connectors.length === 0 ? (
        <>
        {/* The project scope sits top right, like the table toolbar's, not among the empty state's actions. */}
        <div className="flex justify-end empty:hidden"><ConnectorProjectSwitch /></div>
        <DashboardEmptyState
          className="min-h-[420px]"
          title="No integrations configured"
          description="Add a read-only integration such as GitHub, Kubernetes, Prometheus, Grafana, Sentry, or logs so Copilot can collect cited incident evidence."
          icon={<Cable className="h-10 w-10" />}
          action={
            <div className="flex flex-col gap-2 sm:flex-row">
              <SreSetupGuideDialog status={setupStatus} />
              <Button onClick={() => setIsCreateOpen(true)}>
                <Plus className="mr-2 h-4 w-4" />
                Add integration
              </Button>
            </div>
          }
        />
        </>
      ) : (
        <DataTable
          columns={columns}
          data={connectors}
          // Secondary columns stay available under View so the table fits without sideways scrolling.
          initialColumnVisibility={{ id: false, scope: false, riskLevel: false }}
          renderToolbar={(table) => (
            <ConnectorsToolbar
              table={table}
              onAddConnector={() => setIsCreateOpen(true)}
              onAddBinding={() => setIsBindingDialogOpen(true)}
              onOpenSetupGuide={() => setIsSetupGuideOpen(true)}
              onOpenSavedQueries={onOpenSavedQueries}
            />
          )}
          onRowClick={(row) =>
            supportsEvidenceSearch(row.original)
              ? openSearchDialog(row.original)
              : setRotatingCredentialConnector(row.original)
          }
          entityLabel="integrations"
          meta={{
            onSearch: openSearchDialog,
            onValidate: validateConnector,
            onViewJob: viewLatestJobResult,
            onRotate: setRotatingCredentialConnector,
            onDisable: setDisablingConnector,
            onDelete: setDeletingConnector,
            onManageMcpTools: setMcpToolsConnector,
            isValidating,
            isLoadingJobResult,
            isDisabling,
            globalFilterColumns: [
              "id",
              "name",
              "type",
              "status",
              "executionMode",
              "privateAgent",
              "riskLevel",
              "lastValidationStatus",
            ],
          }}
        />
      )}

      {bindings.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold">Context links</h3>
            <Badge variant="outline" className="rounded-full">
              {bindings.length}
            </Badge>
          </div>
          <DataTable
            columns={contextLinkColumns}
            data={bindings}
            entityLabel="context links"
            fixedPageSize={5}
            meta={{
              onDisable: setDisablingBinding,
              globalFilterColumns: ["provider", "connector"],
            }}
          />
        </div>
      )}

      <SreSetupGuideDialog
        status={setupStatus}
        open={isSetupGuideOpen}
        onOpenChange={setIsSetupGuideOpen}
      />

      {isCreateOpen && (
        <ConnectorFormDialog
          open={isCreateOpen}
          onOpenChange={setIsCreateOpen}
          setupOptions={setupOptions}
          onSaved={handleSaved}
        />
      )}

      {mcpToolsConnector && (
        <McpToolsDialog
          connector={mcpToolsConnector}
          open={Boolean(mcpToolsConnector)}
          onOpenChange={(open) => !open && setMcpToolsConnector(null)}
        />
      )}

      {rotatingCredentialConnector && (
        <ConnectorCredentialDialog
          connector={rotatingCredentialConnector}
          open={Boolean(rotatingCredentialConnector)}
          onOpenChange={(open) => !open && setRotatingCredentialConnector(null)}
          onSaved={handleSaved}
        />
      )}

      <Dialog open={isBindingDialogOpen} onOpenChange={setIsBindingDialogOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Link Copilot context</DialogTitle>
            <DialogDescription>
              Connect an alert destination to a separate read-only integration.
              This improves correlation only; it does not share credentials or
              allow remediation.
            </DialogDescription>
          </DialogHeader>

          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              submitBinding();
            }}
          >
            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-1.5">
                <label
                  htmlFor="binding-provider"
                  className="text-sm font-medium"
                >
                  Alert provider
                </label>
                <Select
                  value={bindingProviderId || undefined}
                  onValueChange={(value) => {
                    setBindingProviderId(value);
                    setBindingConnectorId("");
                    setBindingServiceId("all");
                  }}
                >
                  <SelectTrigger id="binding-provider">
                    <SelectValue placeholder="Select provider" />
                  </SelectTrigger>
                  <SelectContent>
                    {bindingSetupOptions.notificationProviders.map(
                      (provider) => (
                        <SelectItem key={provider.id} value={provider.id}>
                          {provider.name} ·{" "}
                          {formatIntegrationKey(provider.integrationKey)}
                        </SelectItem>
                      ),
                    )}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="binding-connector"
                  className="text-sm font-medium"
                >
                  Read-only integration
                </label>
                <Select
                  value={bindingConnectorId || undefined}
                  onValueChange={(value) => {
                    setBindingConnectorId(value);
                    setBindingServiceId("all");
                  }}
                  disabled={!bindingProviderId}
                >
                  <SelectTrigger id="binding-connector">
                    <SelectValue placeholder="Select integration" />
                  </SelectTrigger>
                  <SelectContent>
                    {compatibleBindingConnectors.map((connector) => (
                      <SelectItem key={connector.id} value={connector.id}>
                        {connector.name} · {formatConnectorType(connector.type)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="binding-service" className="text-sm font-medium">
                Service scope
              </label>
              <Select
                value={bindingServiceId}
                onValueChange={setBindingServiceId}
                disabled={!bindingConnectorId}
              >
                <SelectTrigger id="binding-service">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {selectedBindingConnector?.scopedServiceIds.length ? null : (
                    <SelectItem value="all">Project-wide</SelectItem>
                  )}
                  {bindingServiceOptions.map((service) => (
                    <SelectItem key={service.id} value={service.id}>
                      {service.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                If the integration is service-scoped, choose one of its allowed
                services. Project-wide links are available only for project-wide
                integrations.
              </p>
            </div>

            {selectedBindingProvider && (
              <div className="rounded-lg border bg-muted/30 p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="secondary">
                    {formatIntegrationKey(
                      selectedBindingProvider.integrationKey,
                    )}
                  </Badge>
                  <Badge variant="outline">
                    {selectedBindingProvider.defaultCorrelationStrategy.replace(
                      /_/g,
                      " ",
                    )}
                  </Badge>
                </div>
                <p className="mt-2 text-muted-foreground">
                  Supercheck will use delivery metadata such as dedup keys,
                  aliases, incident URLs, or chat threads to seed Copilot
                  context.
                </p>
              </div>
            )}

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
              <Button
                type="button"
                variant="outline"
                onClick={() => setIsBindingDialogOpen(false)}
                disabled={isSavingBinding}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={
                  isSavingBinding ||
                  !bindingProviderId ||
                  !bindingConnectorId ||
                  (Boolean(selectedBindingConnector?.scopedServiceIds.length) &&
                    bindingServiceId === "all")
                }
              >
                {isSavingBinding && (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                )}
                Link context
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(searchConnector)}
        onOpenChange={(open) => {
          if (open) return;
          searchGenerationRef.current += 1;
          setSearchConnector(null);
        }}
      >
        <DialogContent className="max-h-[calc(100svh-1rem)] w-[calc(100vw-1rem)] max-w-2xl gap-0 overflow-hidden p-0 sm:max-h-[min(90svh,760px)] sm:w-[calc(100vw-2rem)]">
          <DialogHeader className="border-b px-5 py-5 sm:px-6">
            <DialogTitle>Preview integration data</DialogTitle>
            <DialogDescription>
              Run the kind of read-only query Copilot runs, to check what it can
              see.
            </DialogDescription>
          </DialogHeader>

          {searchConnector && (
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 [scrollbar-width:thin] sm:px-6">
              {(() => {
                const guide = getConnectorQueryGuide(searchConnector.type);
                const builder = getConnectorQueryBuilder(searchConnector.type);
                const availableServices = servicesForConnector(searchConnector);
                const activeFilters = Object.entries(searchFilters);
                const searchWindows = getSearchWindows(
                  searchConnector.defaultTimeWindowMinutes,
                );
                const widenTo =
                  searchWindows
                    .map((window) => Number(window.value))
                    .filter((minutes) => minutes > searchedWindowMinutes)
                    .pop() ?? 0;

                return (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 px-3 py-2.5">
                      <div className="flex items-center gap-2">
                        <ShieldCheck className="h-4 w-4 text-success" />
                        <span className="text-sm font-medium">
                          Read-only query
                        </span>
                        <Badge variant="outline">
                          {formatConnectorType(searchConnector.type)}
                        </Badge>
                      </div>
                      <span className="text-xs text-muted-foreground">
                        Up to {searchConnector.outputLimits.maxRows} results ·{" "}
                        {searchConnector.outputLimits.maxSeconds}s limit
                      </span>
                    </div>

                    <form
                      className="grid gap-4 sm:grid-cols-[1fr_160px]"
                      onSubmit={(event) => {
                        event.preventDefault();
                        submitConnectorSearch();
                      }}
                    >
                      <div className="space-y-1.5">
                        <label
                          htmlFor="connector-search-service"
                          className="text-sm font-medium"
                        >
                          Service
                        </label>
                        <Select
                          value={searchServiceId || undefined}
                          onValueChange={updateSearchService}
                        >
                          <SelectTrigger id="connector-search-service">
                            <SelectValue placeholder="Select service" />
                          </SelectTrigger>
                          <SelectContent>
                            {availableServices.map((service) => (
                              <SelectItem key={service.id} value={service.id}>
                                {service.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1.5">
                        <label
                          htmlFor="connector-search-window"
                          className="text-sm font-medium"
                        >
                          Window
                        </label>
                        <Select
                          value={searchTimeWindowMinutes}
                          onValueChange={setSearchTimeWindowMinutes}
                        >
                          <SelectTrigger id="connector-search-window">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {searchWindows.map((window) => (
                              <SelectItem
                                key={window.value}
                                value={window.value}
                              >
                                {window.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1.5 sm:col-span-2">
                        <label
                          htmlFor="connector-search-query"
                          className="text-sm font-medium"
                        >
                          {guide.queryLabel}
                        </label>
                        <Input
                          id="connector-search-query"
                          ref={searchQueryInputRef}
                          value={searchQuery}
                          onChange={(event) => {
                            setSearchQuery(event.target.value);
                            setIsSearchQueryEdited(true);
                            setSearchResult(null);
                            setSearchError(null);
                          }}
                          placeholder={guide.queryPlaceholder}
                        />
                        {searchConnector.type === "kubernetes" && (
                          <div className="space-y-1.5 pt-2">
                            <label
                              htmlFor="connector-search-namespace"
                              className="text-sm font-medium"
                            >
                              Namespace
                            </label>
                            <Input
                              id="connector-search-namespace"
                              value={searchFilters.namespace ?? ""}
                              onChange={(event) =>
                                setSearchFilters((current) => ({
                                  ...current,
                                  namespace: event.target.value,
                                }))
                              }
                              placeholder="supercheck"
                              required
                            />
                            <p className="text-xs text-muted-foreground">
                              Kubernetes queries need a namespace. Listing pods
                              across the whole cluster is not allowed.
                            </p>
                          </div>
                        )}
                        {activeFilters.length > 0 && (
                          <div
                            className="flex flex-wrap gap-2 pt-1"
                            aria-label="Active search filters"
                          >
                            {activeFilters.map(([key, value]) => (
                              <Badge
                                key={key}
                                variant="secondary"
                                className="font-mono text-[11px]"
                              >
                                {key}: {value}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>
                      {availableServices.length === 0 && (
                        <div className="rounded-md border border-warning/30 bg-warning/10 p-3 text-sm text-warning sm:col-span-2">
                          No matching services are available for this integration
                          scope.
                        </div>
                      )}
                      <div className="flex justify-end sm:col-span-2">
                        <Button
                          type="submit"
                          disabled={
                            isSearchingConnector ||
                            !searchServiceId ||
                            !searchQuery.trim() ||
                            (searchConnector.type === "kubernetes" &&
                              !searchFilters.namespace?.trim())
                          }
                        >
                          {isSearchingConnector && (
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          )}
                          Run query
                        </Button>
                      </div>
                    </form>

                    <div className="divide-y rounded-lg border">
                      <Collapsible
                        open={isQueryGuideOpen}
                        onOpenChange={setIsQueryGuideOpen}
                      >
                        <CollapsibleTrigger asChild>
                          <button
                            type="button"
                            className="flex w-full items-center justify-between gap-3 px-3 py-3 text-left hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          >
                            <span>
                              <span className="block text-sm font-medium">
                                Query examples
                              </span>
                              <span className="block text-xs text-muted-foreground">
                                Use a tested {guide.label} starting point.
                              </span>
                            </span>
                            <ChevronDown
                              className={cn(
                                "h-4 w-4 shrink-0 text-muted-foreground transition-transform",
                                isQueryGuideOpen && "rotate-180",
                              )}
                            />
                          </button>
                        </CollapsibleTrigger>
                        <CollapsibleContent className="border-t bg-muted/10 p-3">
                          <p className="mb-3 text-xs text-muted-foreground">
                            {guide.setupHint}
                          </p>
                          <div className="grid gap-2 sm:grid-cols-2">
                            {guide.examples.map((example) => (
                              <button
                                key={example.label}
                                type="button"
                                onClick={() => {
                                  setSearchQuery(example.query);
                                  setIsSearchQueryEdited(true);
                                  setSearchResult(null);
                                  setIsQueryGuideOpen(false);
                                }}
                                className="rounded-md border bg-background p-2.5 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <span className="block text-xs font-medium">
                                  {example.label}
                                </span>
                                <code className="mt-1.5 block break-words rounded bg-muted px-2 py-1 font-mono text-xs">
                                  {example.query}
                                </code>
                                <span className="mt-1.5 block text-xs text-muted-foreground">
                                  {example.description}
                                </span>
                              </button>
                            ))}
                          </div>
                        </CollapsibleContent>
                      </Collapsible>

                      {builder && (
                        <Collapsible
                          open={isQueryBuilderOpen}
                          onOpenChange={setIsQueryBuilderOpen}
                        >
                          <CollapsibleTrigger asChild>
                            <button
                              type="button"
                              className="flex w-full items-center justify-between gap-3 px-3 py-3 text-left hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            >
                              <span>
                                <span className="block text-sm font-medium">
                                  Build a query
                                </span>
                                <span className="block text-xs text-muted-foreground">
                                  Create a valid query from structured fields.
                                </span>
                              </span>
                              <ChevronDown
                                className={cn(
                                  "h-4 w-4 shrink-0 text-muted-foreground transition-transform",
                                  isQueryBuilderOpen && "rotate-180",
                                )}
                              />
                            </button>
                          </CollapsibleTrigger>
                          <CollapsibleContent className="border-t bg-muted/10 p-3">
                            <div className="mb-3">
                              <p className="text-sm font-medium">
                                {builder.title}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                {builder.description}
                              </p>
                            </div>
                            <div className="grid gap-3 sm:grid-cols-2">
                              {builder.fields.map((field) => (
                                <div key={field.id} className="space-y-1.5">
                                  <label
                                    htmlFor={`query-builder-${field.id}`}
                                    className="text-xs font-medium"
                                  >
                                    {field.label}
                                  </label>
                                  <Input
                                    id={`query-builder-${field.id}`}
                                    value={queryBuilderValues[field.id] ?? ""}
                                    onChange={(event) => {
                                      const value = event.target.value;
                                      setQueryBuilderValues((current) => ({
                                        ...current,
                                        [field.id]: value,
                                      }));
                                    }}
                                    placeholder={field.placeholder}
                                  />
                                  <p className="text-[11px] leading-4 text-muted-foreground">
                                    {field.help}
                                  </p>
                                </div>
                              ))}
                            </div>
                            <div className="mt-4 flex justify-end">
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={applyQueryBuilder}
                              >
                                Use built query
                              </Button>
                            </div>
                          </CollapsibleContent>
                        </Collapsible>
                      )}
                    </div>

                    {searchError && (
                      <Alert variant="error">
                        <AlertDescription>{searchError}</AlertDescription>
                      </Alert>
                    )}

                    {searchResult && (
                      <div className="space-y-3 rounded-lg border p-3">
                        {searchResult.privateAgentJobId ? (
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                            <div>
                              <p className="text-sm font-medium">
                                {searchResult.message}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                Private Agent job {searchResult.privateAgentJobId}
                              </p>
                            </div>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={isLoadingJobResult}
                              onClick={() =>
                                loadPrivateAgentJobResult(
                                  searchResult.privateAgentJobId!,
                                  true,
                                )
                              }
                            >
                              {isLoadingJobResult && (
                                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                              )}
                              View job result
                            </Button>
                          </div>
                        ) : searchResult.evidence.length === 0 &&
                          searchResult.truncated ? (
                          <div className="space-y-2">
                            <p className="text-sm font-medium">
                              Nothing to show, but the search was incomplete.
                            </p>
                            <p className="text-xs text-muted-foreground">
                              Matches may be too large to show, or the provider
                              stopped before checking everything. Narrow the query or
                              use a shorter time window.
                            </p>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => searchQueryInputRef.current?.focus()}
                            >
                              Edit query
                            </Button>
                          </div>
                        ) : searchResult.evidence.length === 0 ? (
                          <div className="space-y-2">
                            <p className="text-sm font-medium">
                              No matching data in the last{" "}
                              {formatWindow(searchedWindowMinutes)}.
                            </p>
                            <div className="flex flex-wrap gap-2">
                              {widenTo > searchedWindowMinutes && (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={isSearchingConnector}
                                    onClick={() => {
                                      setSearchTimeWindowMinutes(String(widenTo));
                                      submitConnectorSearch(widenTo);
                                    }}
                                  >
                                    Widen to {formatWindow(widenTo)}
                                  </Button>
                                )}
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() =>
                                  searchQueryInputRef.current?.focus()
                                }
                              >
                                Edit query
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <p className="text-xs text-muted-foreground">
                              Showing {searchResult.evidence.length} result
                              {searchResult.evidence.length === 1 ? "" : "s"}
                              {searchResult.truncated
                                ? ". More matched than are shown."
                                : "."}
                            </p>
                            <ul className="divide-y rounded-md border">
                              {searchResult.evidence.map((item) => (
                                <EvidenceRow key={item.id} item={item} />
                              ))}
                            </ul>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(jobResult)}
        onOpenChange={(open) => !open && setJobResult(null)}
      >
        <DialogContent className="max-h-[calc(100svh-1rem)] w-[calc(100vw-1rem)] max-w-4xl gap-3 overflow-y-auto p-5 sm:w-full">
          <DialogHeader>
            <DialogTitle>Private Agent job result</DialogTitle>
            <DialogDescription>
              Sanitized result summary for the latest integration query job. Raw
              integration payloads and credentials are not shown.
            </DialogDescription>
          </DialogHeader>

          {jobResult && (
            <div className="space-y-4">
              <div className="grid gap-3 rounded-lg border p-3 text-sm md:grid-cols-3">
                <div>
                  <p className="text-xs text-muted-foreground">Status</p>
                  <Badge
                    variant="outline"
                    className={cn(
                      "mt-1 capitalize",
                      jobStatusClasses[jobResult.status],
                    )}
                  >
                    {jobResult.status.replace(/_/g, " ")}
                  </Badge>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Integration</p>
                  <p className="mt-1 font-medium">
                    {jobResult.connectorName ?? "Unknown integration"}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Evidence</p>
                  <p className="mt-1 font-medium">
                    {jobResult.evidence.length} item
                    {jobResult.evidence.length === 1 ? "" : "s"}
                    {jobResult.truncated ? " (truncated)" : ""}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Started</p>
                  <p className="mt-1">{formatDateTime(jobResult.startedAt)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Completed</p>
                  <p className="mt-1">
                    {formatDateTime(jobResult.completedAt)}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Duration</p>
                  <p className="mt-1">
                    {jobResult.durationMs === null
                      ? "Not recorded"
                      : `${jobResult.durationMs}ms`}
                  </p>
                </div>
              </div>

              {jobResult.errorCode && (
                <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
                  {jobError(jobResult.errorCode)}
                </div>
              )}

              {jobResult.evidence.length === 0 ? (
                <DashboardEmptyState
                  className="min-h-[260px]"
                  title="No evidence returned"
                  description={
                    jobResult.status === "failed"
                      ? "The job failed before any evidence was returned. Review the sanitized error above."
                      : jobResult.status === "completed"
                        ? jobResult.truncated
                          ? "The search was incomplete, so matching evidence may exist. Narrow the query or use a shorter time window."
                          : "The search completed successfully without matching evidence."
                        : "The job is still waiting for a result."
                  }
                  icon={<FileSearch className="h-10 w-10" />}
                />
              ) : (
                <div className="space-y-2">
                  {jobResult.evidence.map((item) => (
                    <div key={item.id} className="rounded-lg border p-3">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="font-medium">{item.title}</p>
                            <Badge variant="secondary">
                              {item.evidenceType}
                            </Badge>
                          </div>
                          <p className="text-sm text-muted-foreground">
                            {item.summary}
                          </p>
                          <p className="truncate text-xs text-muted-foreground">
                            {item.sourceUri}
                          </p>
                        </div>
                        <div className="shrink-0 text-xs text-muted-foreground sm:text-right">
                          <p>{formatDateTime(item.observedAt)}</p>
                          <p className="font-mono">
                            {item.resultHash.slice(0, 12)}
                          </p>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(disablingBinding)}
        onOpenChange={(open) => !open && setDisablingBinding(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disable context link?</AlertDialogTitle>
            <AlertDialogDescription>
              Copilot will stop using this provider-to-integration link for future
              correlation. Existing incidents, evidence, and audit history are
              preserved.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isSavingBinding}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                confirmDisableBinding();
              }}
              disabled={isSavingBinding}
            >
              {isSavingBinding && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              Disable link
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={Boolean(deletingConnector)}
        onOpenChange={(open) => !open && setDeletingConnector(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete integration?</AlertDialogTitle>
            <AlertDialogDescription>
              {deletingConnector?.name}, its credential, saved queries and alert
              links are removed for good. Evidence already collected in
              investigations is kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDisabling}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: "destructive" })}
              onClick={(event) => {
                event.preventDefault();
                confirmDelete();
              }}
              disabled={isDisabling}
            >
              {isDisabling && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Delete integration
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={Boolean(disablingConnector)}
        onOpenChange={(open) => !open && setDisablingConnector(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disable integration?</AlertDialogTitle>
            <AlertDialogDescription>
              {disablingConnector?.name} will stop being available to SRE
              investigations. Existing evidence and audit history are preserved.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDisabling}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                confirmDisable();
              }}
              disabled={isDisabling}
            >
              {isDisabling && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Disable integration
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
