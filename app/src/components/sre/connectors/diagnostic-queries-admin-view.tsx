"use client";

import { useState, useTransition } from "react";
import { DIAGNOSTIC_RECIPE_LIMITS } from "@/lib/sre/connectors/diagnostic-query-limits";
import { Loader2, Plus, SquareLibrary } from "lucide-react";
import { toast } from "sonner";

import {
  createSreDiagnosticQuery,
  disableSreDiagnosticQuery,
  type SreDiagnosticQueryListItem,
  type SreDiagnosticQuerySetupOptions,
} from "@/actions/sre-diagnostic-queries";
import type { SreOnboardingStatus } from "@/actions/sre-onboarding";
import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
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
import { Badge } from "@/components/ui/badge";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  getDiagnosticQueryAdapterRecipes,
  type DiagnosticQueryAdapterRecipe,
} from "@/lib/sre/connectors/diagnostic-query-adapters";
import { DataTable } from "@/components/sre/data-table/data-table";
import { columns } from "@/components/sre/data-table/runbooks/columns";
import { RunbooksToolbar } from "@/components/sre/data-table/runbooks/toolbar";
import { SreSetupGuideDialog } from "@/components/sre/onboarding/sre-setup-guide-dialog";

type DiagnosticQueriesAdminViewProps = {
  initialQueries: SreDiagnosticQueryListItem[];
  setupOptions: SreDiagnosticQuerySetupOptions;
  loadError: string | null;
  setupStatus?: SreOnboardingStatus | null;
  onSetupChanged?: () => void;
};

const queryTypes = ["promql", "logql", "traceql", "http_get"] as const;

function formatBytes(value: number) {
  if (value >= 1024 * 1024) {
    return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
  }
  return `${Math.round(value / 1024)} KiB`;
}

function parseJsonObject(value: string, label: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/** The first field-level message names the problem; the action's own error is only a summary. */
const FIELD_LABELS: Record<string, string> = {
  connectorId: "Integration",
  name: "Title",
  queryType: "Query type",
  template: "Template",
  parameterSchema: "Parameter schema",
  allowlist: "Allowlist",
  maxRows: "Max rows",
  maxBytes: "Max bytes",
  maxSeconds: "Max seconds",
};

function firstFieldError(result: { error: string; fieldErrors?: Record<string, string[]> }) {
  const entry = Object.entries(result.fieldErrors ?? {}).find(([, messages]) => messages.length > 0);
  return entry ? `${FIELD_LABELS[entry[0]] ?? entry[0]}: ${entry[1][0]}` : result.error;
}

function stringifyJson(value: Record<string, unknown>) {
  return JSON.stringify(value, null, 2);
}

export function DiagnosticQueriesAdminView({
  initialQueries,
  setupOptions,
  loadError,
  setupStatus = null,
  onSetupChanged,
}: DiagnosticQueriesAdminViewProps) {
  const availableConnectors = setupOptions.connectors.filter(
    (connector) => connector.status !== "disabled",
  );
  const [queries, setQueries] = useState(initialQueries);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [pendingDisableQuery, setPendingDisableQuery] =
    useState<SreDiagnosticQueryListItem | null>(null);
  const [isDisabling, startDisableTransition] = useTransition();
  const [form, setForm] = useState({
    connectorId: availableConnectors[0]?.id ?? "",
    name: "",
    queryType: "promql",
    template: "",
    parameterSchema: "{}",
    allowlist: '{\n  "metrics": []\n}',
    maxRows: String(DIAGNOSTIC_RECIPE_LIMITS.maxRows),
    maxBytes: String(DIAGNOSTIC_RECIPE_LIMITS.maxBytes),
    maxSeconds: String(DIAGNOSTIC_RECIPE_LIMITS.maxSeconds),
  });

  const selectedConnector = availableConnectors.find(
    (connector) => connector.id === form.connectorId,
  );
  const adapterRecipes = selectedConnector
    ? getDiagnosticQueryAdapterRecipes(selectedConnector.type)
    : [];

  const upsertQuery = (query: SreDiagnosticQueryListItem) => {
    setQueries((current) => {
      const exists = current.some((item) => item.id === query.id);
      if (exists) {
        return current.map((item) => (item.id === query.id ? query : item));
      }
      return [query, ...current];
    });
  };

  const createQuery = () => {
    // The button stays enabled so a missing field says which one; a disabled button gave no feedback at all.
    if (!selectedConnector) {
      toast.error("Choose an integration for the query");
      return;
    }
    if (!form.name.trim()) {
      toast.error("Add a title for the query");
      return;
    }
    if (!form.template.trim()) {
      toast.error("Add a query template");
      return;
    }

    let parameterSchema: Record<string, unknown>;
    let allowlist: Record<string, unknown>;

    try {
      parameterSchema = parseJsonObject(
        form.parameterSchema,
        "Parameter schema",
      );
      allowlist = parseJsonObject(form.allowlist, "Allowlist");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Invalid JSON");
      return;
    }

    startTransition(async () => {
      const result = await createSreDiagnosticQuery({
        connectorId: form.connectorId,
        name: form.name,
        queryType: form.queryType as
          | "promql"
          | "logql"
          | "traceql"
          | "http_get",
        template: form.template,
        parameterSchema,
        allowlist,
        maxRows: Number(form.maxRows),
        maxBytes: Number(form.maxBytes),
        maxSeconds: Number(form.maxSeconds),
      }).catch(() => null);

      if (!result) {
        toast.error("Could not save the query. Try again.");
        return;
      }

      if (!result.success) {
        toast.error(firstFieldError(result));
        return;
      }

      if (result.query) {
        upsertQuery(result.query);
      }
      onSetupChanged?.();
      toast.success(result.message);
      setIsCreateOpen(false);
      setForm((current) => ({ ...current, name: "", template: "" }));
    });
  };

  const applyRecipe = (recipe: DiagnosticQueryAdapterRecipe) => {
    setForm((current) => ({
      ...current,
      name: recipe.name,
      queryType: recipe.queryType,
      template: recipe.template,
      parameterSchema: stringifyJson(recipe.parameterSchema),
      allowlist: stringifyJson(recipe.allowlist),
      maxRows: String(recipe.limits.maxRows),
      maxBytes: String(recipe.limits.maxBytes),
      maxSeconds: String(recipe.limits.maxSeconds),
    }));
  };

  const confirmDisableQuery = () => {
    if (!pendingDisableQuery) return;

    const query = pendingDisableQuery;
    startDisableTransition(async () => {
      const result = await disableSreDiagnosticQuery({ id: query.id }).catch(
        () => null,
      );
      if (!result) {
        toast.error("Could not disable the query. Try again.");
        return;
      }

      if (!result.success) {
        toast.error(result.error);
        return;
      }

      if (result.query) {
        upsertQuery(result.query);
      }
      onSetupChanged?.();
      toast.success(result.message);
      setPendingDisableQuery(null);
    });
  };

  const onDelete = (query: SreDiagnosticQueryListItem) => {
    setPendingDisableQuery(query);
  };

  if (loadError) {
    return (
      <DashboardEmptyState
        className="min-h-[420px]"
        title="Saved queries unavailable"
        description={loadError}
        icon={<SquareLibrary className="h-10 w-10" />}
      />
    );
  }

  return (
    <div className="min-w-0 space-y-4">
      {availableConnectors.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
          <p>
            Add or enable an evidence integration to create saved queries. They
            are scoped to one integration and stay read-only.
          </p>
          <SreSetupGuideDialog status={setupStatus} />
        </div>
      ) : queries.length === 0 ? (
        <DashboardEmptyState
          className="min-h-[420px]"
          title="No saved queries"
          description="Save a read-only query for a question your team repeats, such as service error rate or recent error logs."
          icon={<SquareLibrary className="h-10 w-10" />}
          action={
            <div className="flex flex-col gap-2 sm:flex-row">
              <SreSetupGuideDialog status={setupStatus} />
              <Button onClick={() => setIsCreateOpen(true)}>
                <Plus className="mr-2 h-4 w-4" />
                Add query
              </Button>
            </div>
          }
        />
      ) : (
        <div className="min-w-0 max-w-full overflow-x-auto">
          <DataTable
            columns={columns}
            data={queries}
            renderToolbar={(table) => (
              <RunbooksToolbar
                table={table}
                onAdd={() => setIsCreateOpen(true)}
                setupGuide={<SreSetupGuideDialog status={setupStatus} />}
              />
            )}
            entityLabel="saved queries"
            fixedPageSize={6}
            meta={{
              onDelete,
              isDisabling,
              globalFilterColumns: [
                "id",
                "name",
                "queryType",
                "connectorName",
                "connectorType",
                "status",
              ],
            }}
          />
        </div>
      )}

      <Dialog open={isCreateOpen} onOpenChange={setIsCreateOpen}>
        <DialogContent className="max-h-[calc(100svh-2rem)] w-[calc(100vw-2rem)] gap-0 overflow-y-auto p-0 sm:max-w-[920px]">
          <DialogHeader className="border-b px-6 py-5">
            <DialogTitle>Add saved query</DialogTitle>
            <DialogDescription>
              Save a bounded, read-only query for future investigations.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 px-6 py-5">
            <div className="grid gap-4 lg:grid-cols-12">
              <div className="grid gap-2 lg:col-span-6">
                <Label>Integration</Label>
                <Select
                  value={form.connectorId}
                  onValueChange={(value) =>
                    setForm((current) => ({ ...current, connectorId: value }))
                  }
                >
                  <SelectTrigger aria-label="Integration">
                    <SelectValue placeholder="Choose integration" />
                  </SelectTrigger>
                  <SelectContent>
                    {availableConnectors.map((connector) => (
                      <SelectItem key={connector.id} value={connector.id}>
                        {connector.name} ({connector.type})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-2 lg:col-span-6">
                <Label>Title</Label>
                <Input aria-label="Title"
                  value={form.name}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      name: event.target.value,
                    }))
                  }
                  placeholder="High latency by route"
                />
              </div>
            </div>
            {adapterRecipes.length > 0 && (
              <div className="rounded-lg border bg-muted/20 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-medium">Query templates</p>
                  <p className="text-xs text-muted-foreground">
                    Optional starting points for this integration.
                  </p>
                </div>
                <div className="mt-3 grid gap-2 md:grid-cols-3">
                  {adapterRecipes.map((recipe) => (
                    <button
                      key={recipe.id}
                      type="button"
                      onClick={() => applyRecipe(recipe)}
                      className="rounded-md border bg-background p-2 text-left transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="block text-xs font-medium">
                        {recipe.name}
                      </span>
                      <Badge variant="outline" className="mt-1">
                        {recipe.queryType}
                      </Badge>
                      <span className="mt-1 line-clamp-2 block text-xs text-muted-foreground">
                        {recipe.description}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="grid gap-4 lg:grid-cols-4">
              <div className="grid gap-2">
                <Label>Type</Label>
                <Select
                  value={form.queryType}
                  onValueChange={(value) =>
                    setForm((current) => ({ ...current, queryType: value }))
                  }
                >
                  <SelectTrigger aria-label="Type">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {queryTypes.map((type) => (
                      <SelectItem key={type} value={type}>
                        {type}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-2">
                <Label>Rows</Label>
                <Input aria-label="Rows"
                  type="number"
                  min={1}
                  max={DIAGNOSTIC_RECIPE_LIMITS.maxRows}
                  value={form.maxRows}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      maxRows: event.target.value,
                    }))
                  }
                />
              </div>
              <div className="grid gap-2">
                <Label>Bytes</Label>
                <Input aria-label="Bytes"
                  type="number"
                  min={1024}
                  max={DIAGNOSTIC_RECIPE_LIMITS.maxBytes}
                  value={form.maxBytes}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      maxBytes: event.target.value,
                    }))
                  }
                />
              </div>
              <div className="grid gap-2">
                <Label>Seconds</Label>
                <Input aria-label="Seconds"
                  type="number"
                  min={1}
                  max={DIAGNOSTIC_RECIPE_LIMITS.maxSeconds}
                  value={form.maxSeconds}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      maxSeconds: event.target.value,
                    }))
                  }
                />
              </div>
            </div>
            <div className="grid gap-2">
              <Label>Template</Label>
              <Textarea aria-label="Template"
                value={form.template}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    template: event.target.value,
                  }))
                }
                rows={4}
                placeholder='sum(rate(http_request_duration_seconds_count{service="$service"}[5m])) by (route)'
              />
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <div className="grid gap-2">
                <Label>Parameter schema JSON</Label>
                <Textarea aria-label="Parameter schema JSON"
                  value={form.parameterSchema}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      parameterSchema: event.target.value,
                    }))
                  }
                  rows={4}
                  className="font-mono text-xs"
                />
              </div>
              <div className="grid gap-2">
                <Label>Allowlist JSON</Label>
                <Textarea aria-label="Allowlist JSON"
                  value={form.allowlist}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      allowlist: event.target.value,
                    }))
                  }
                  rows={4}
                  className="font-mono text-xs"
                />
              </div>
            </div>
          </div>
          <DialogFooter className="border-t px-6 py-4">
            <Button variant="outline" onClick={() => setIsCreateOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={createQuery}
              disabled={isPending}
            >
              {isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save query
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(pendingDisableQuery)}
        onOpenChange={(open) => {
          if (!open) setPendingDisableQuery(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disable saved query?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes {pendingDisableQuery?.name} from investigation
              tooling. The definition remains stored but will not be available
              to SRE agents until re-enabled.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                confirmDisableQuery();
              }}
              disabled={isDisabling}
            >
              {isDisabling && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Disable query
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
