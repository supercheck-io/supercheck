"use client";

import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { DeliveryHistory } from "./delivery-history";
import React, { useState, useEffect, useCallback, useRef } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableMessageRow,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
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
import {
  Mail,
  Trash2,
  RefreshCw,
  Search,
  Download,
  AlertCircle,
  CheckCircle2,
  Clock,
  Loader2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Users,
  Slack,
  Webhook,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  CalendarIcon,
  KeyRound,
  Copy,
} from "lucide-react";
import { UUIDField } from "@/components/ui/uuid-field";
import { TruncatedTextWithTooltip } from "@/components/ui/truncated-text-with-tooltip";
import { pageSizeOptions, useFitPageSize } from "@/hooks/use-fit-page-size";
import { RowActionsMenu } from "./row-actions-menu";
import { ListErrorState } from "@/components/shared/list-states";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { unreachable } from "@/lib/unreachable-action";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { format } from "date-fns";
import {
  getStatusPageSubscribers,
  deleteSubscriber,
  resendVerificationEmail,
  resendWebhookVerification,
  rotateSubscriberWebhookSecret,
} from "@/actions/get-status-page-subscribers";
import { ACTION_ICON } from "@/lib/action-icons";
import { escapeCSV } from "@/lib/csv";

type Subscriber = {
  id: string;
  email: string | null;
  endpoint: string | null;
  mode: string;
  verifiedAt: Date | null;
  quarantinedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
};

/** One status for badge, sort and CSV: quarantine wins over verified, which wins over pending. */
export function getSubscriberStatus(s: Pick<Subscriber, "verifiedAt" | "quarantinedAt">) {
  return s.quarantinedAt ? "quarantined" : s.verifiedAt ? "verified" : "pending";
}

const STATUS_LABEL = { quarantined: "Quarantined", verified: "Verified", pending: "Pending" } as const;

type SubscribersTabProps = {
  statusPageId: string;
  canUpdate: boolean;
};

export function SubscribersTab({ statusPageId, canUpdate }: SubscribersTabProps) {
  const [subscribers, setSubscribers] = useState<Subscriber[]>([]);
  // Whether the last successful load left rows on screen (read by loadSubscribers without re-creating it).
  const hasRows = useRef(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [stats, setStats] = useState({ total: 0, verified: 0, pending: 0, quarantined: 0 });
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [subscriberToDelete, setSubscriberToDelete] = useState<string | null>(
    null
  );
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [rotateSubscriberId, setRotateSubscriberId] = useState<string | null>(null);
  // Secrets waiting to be shown once, oldest first: overlapping rotations or resends each keep theirs.
  // Each secret keeps its endpoint, so a queue of several says which receiver each one belongs to.
  const [pendingSecrets, setPendingSecrets] = useState<Array<{ secret: string; endpoint: string | null }>>([]);
  const rotatedSecret = pendingSecrets[0]?.secret ?? null;
  const rotatedEndpoint = pendingSecrets[0]?.endpoint ?? null;
  const endpointOf = (id: string) => subscribers.find((s) => s.id === id)?.endpoint ?? null;
  const showSecret = (secret: string, endpoint: string | null) => setPendingSecrets((queue) => [...queue, { secret, endpoint }]);
  const dismissSecret = () => setPendingSecrets((queue) => queue.slice(1));

  const handleRotateSecret = async () => {
    if (!rotateSubscriberId) return;
    setActionLoading(rotateSubscriberId);
    const endpoint = endpointOf(rotateSubscriberId);
    const result = await rotateSubscriberWebhookSecret(rotateSubscriberId).catch(unreachable);
    setActionLoading(null);
    setRotateSubscriberId(null);
    if (result.success && result.webhookSecret) showSecret(result.webhookSecret, endpoint);
    else toast.error(result.message);
  };
  const [pageState, setCurrentPage] = useState(1);
  const {
    bodyRef,
    pageSize: itemsPerPage,
    setPageSize: setItemsPerPage,
  } = useFitPageSize();
  const [sortColumn, setSortColumn] = useState<string | null>(null);
  const [sortDirection, setSortDirection] = useState<"asc" | "desc" | null>(
    null
  );

  const loadSubscribers = useCallback(async () => {
    setLoading(true);
    let failure: string | null = null;
    try {
      const result = await getStatusPageSubscribers(statusPageId);
      if (result.success) {
        setSubscribers(result.subscribers);
        hasRows.current = result.subscribers.length > 0;
        setStats(result.stats);
        setLoadError(null);
      } else {
        failure = result.message ?? "Please try again.";
      }
    } catch {
      // A rejected action (offline, or a deploy since the page opened) must not strand the spinner.
      failure = "Please try again.";
    }
    if (failure) {
      setLoadError(failure);
      // The error panel only replaces an empty table, so tell the user when a refresh leaves stale rows.
      if (hasRows.current) toast.error("Failed to load subscribers", { description: failure });
    }
    setLoading(false);
  }, [statusPageId]);

  // Load subscribers on mount - deferred to avoid synchronous setState warning
  useEffect(() => {
    const timeoutId = setTimeout(() => {
      loadSubscribers();
    }, 0);
    return () => clearTimeout(timeoutId);
  }, [loadSubscribers]);

  // Compute filtered subscribers based on search query - using useMemo instead of useEffect+setState
  const filteredSubscribers = React.useMemo(() => {
    if (searchQuery.trim() === "") {
      return subscribers;
    }
    const query = searchQuery.toLowerCase();
    return subscribers.filter(
      (s) =>
        s.email?.toLowerCase().includes(query) ||
        s.endpoint?.toLowerCase().includes(query)
    );
  }, [searchQuery, subscribers]);

  // Sorting function
  const handleSort = (column: string) => {
    if (sortColumn === column) {
      if (sortDirection === "asc") {
        setSortDirection("desc");
      } else if (sortDirection === "desc") {
        setSortColumn(null);
        setSortDirection(null);
      }
    } else {
      setSortColumn(column);
      setSortDirection("asc");
    }
  };

  // Sort subscribers
  const sortedSubscribers = React.useMemo(() => {
    if (!sortColumn || !sortDirection) return filteredSubscribers;

    return [...filteredSubscribers].sort((a, b) => {
      let aValue: string | Date | null = null;
      let bValue: string | Date | null = null;

      switch (sortColumn) {
        case "identifier":
          aValue = a.email || a.endpoint || "";
          bValue = b.email || b.endpoint || "";
          break;
        case "mode":
          aValue = a.mode;
          bValue = b.mode;
          break;
        case "status":
          aValue = getSubscriberStatus(a);
          bValue = getSubscriberStatus(b);
          break;
        case "createdAt":
          aValue = a.createdAt;
          bValue = b.createdAt;
          break;
        default:
          return 0;
      }

      if (aValue === null && bValue === null) return 0;
      if (aValue === null) return sortDirection === "asc" ? 1 : -1;
      if (bValue === null) return sortDirection === "asc" ? -1 : 1;

      if (aValue < bValue) return sortDirection === "asc" ? -1 : 1;
      if (aValue > bValue) return sortDirection === "asc" ? 1 : -1;
      return 0;
    });
  }, [filteredSubscribers, sortColumn, sortDirection]);

  const handleDelete = async () => {
    if (!subscriberToDelete) return;

    setActionLoading(subscriberToDelete);
    const result = await deleteSubscriber(subscriberToDelete).catch(unreachable);

    if (result.success) {
      toast.success("Subscriber removed successfully");
      await loadSubscribers();
    } else {
      toast.error("Failed to remove subscriber", {
        description: result.message,
      });
    }

    setActionLoading(null);
    setDeleteDialogOpen(false);
    setSubscriberToDelete(null);
  };

  const handleResendVerification = async (subscriberId: string) => {
    setActionLoading(subscriberId);
    const result = await resendVerificationEmail(subscriberId).catch(unreachable);

    if (result.success) {
      toast.success("Verification email sent");
    } else {
      toast.error("Failed to send verification email", {
        description: result.message,
      });
    }

    setActionLoading(null);
  };

  const handleResendWebhookVerification = async (subscriberId: string) => {
    setActionLoading(subscriberId);
    const result = await resendWebhookVerification(subscriberId).catch(unreachable);

    if (result.success) {
      // Verifying replaces the pending signing secret; show the new one once.
      toast.success(result.message);
      if (result.webhookSecret) showSecret(result.webhookSecret, endpointOf(subscriberId));
      await loadSubscribers();
    } else {
      toast.error("Webhook verification failed", {
        description: result.message,
      });
    }

    setActionLoading(null);
  };

  const handleExportCSV = () => {
    const csvContent = [
      ["Identifier", "Mode", "Status", "Subscribed Date"],
      ...subscribers.map((s) => [
        s.email || s.endpoint || "",
        s.mode,
        STATUS_LABEL[getSubscriberStatus(s)],
        s.createdAt ? format(new Date(s.createdAt), "yyyy-MM-dd HH:mm") : "",
      ]),
    ]
      .map((row) => row.map(escapeCSV).join(","))
      .join("\n");

    const blob = new Blob([csvContent], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `subscribers-${format(new Date(), "yyyy-MM-dd")}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success("Subscribers exported to CSV");
  };

  // Pagination calculations
  const totalPages = Math.max(1, Math.ceil(sortedSubscribers.length / itemsPerPage));
  // Auto-fit can grow the page size and leave the old page past the end.
  const currentPage = Math.min(pageState, totalPages);
  // Store the clamp too, so the page does not jump back when rows are added later.
  if (pageState !== currentPage) setCurrentPage(currentPage);
  const startIndex = (currentPage - 1) * itemsPerPage;
  const paginatedSubscribers = sortedSubscribers.slice(
    startIndex,
    startIndex + itemsPerPage
  );

  // Keep rows already on screen when a refresh fails; only a failed first load has nothing to show.
  if (!loading && loadError && subscribers.length === 0) {
    return (
      <Card>
        <ListErrorState
          title="Failed to load subscribers"
          error={new Error(loadError)}
          onRetry={loadSubscribers}
        />
      </Card>
    );
  }

  if (loading) {
    return (
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 pb-4">
          <div className="min-w-48 flex-1 space-y-1">
            <div className="flex items-center gap-2">
              <Users className="h-5 w-5 text-muted-foreground" />
              <CardTitle className="text-lg">Subscribers</CardTitle>
            </div>
            <CardDescription>
              Manage users who receive notifications about your status page
              updates
            </CardDescription>
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <div className="relative w-full sm:w-auto">
              <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Search by email or webhook URL..."
                value=""
                disabled
                className="w-full pl-9 sm:w-[300px]"
              />
            </div>
            <Button variant="outline" disabled size="sm">
              <Download className={cn("h-4 w-4 mr-2", ACTION_ICON.download)} />
              Export CSV
            </Button>
          </div>
        </CardHeader>
        <CardContent className="pt-0 space-y-6">
          {/* Stats Cards */}
          <div className="grid gap-4 md:grid-cols-3">
            <div className="p-4 border rounded-lg bg-muted/30">
              <div className="flex items-center gap-3">
                <div className="flex items-center justify-center w-10 h-10 rounded-lg bg-blue-100 dark:bg-blue-900/50">
                  <Mail className="h-5 w-5 text-blue-600 dark:text-blue-400" />
                </div>
                <div>
                  <div className="text-2xl font-bold">-</div>
                  <div className="text-sm text-muted-foreground">
                    Total Subscribers
                  </div>
                </div>
              </div>
            </div>
            <div className="p-4 border rounded-lg bg-muted/30">
              <div className="flex items-center gap-3">
                <div className="flex items-center justify-center w-10 h-10 rounded-lg bg-success/10">
                  <CheckCircle2 className="h-5 w-5 text-success" />
                </div>
                <div>
                  <div className="text-2xl font-bold">-</div>
                  <div className="text-sm text-muted-foreground">Verified</div>
                </div>
              </div>
            </div>
            <div className="p-4 border rounded-lg bg-muted/30">
              <div className="flex items-center gap-3">
                <div className="flex items-center justify-center w-10 h-10 rounded-lg bg-warning/10">
                  <Clock className="h-5 w-5 text-warning" />
                </div>
                <div>
                  <div className="text-2xl font-bold">-</div>
                  <div className="text-sm text-muted-foreground">
                    Pending Verification
                  </div>
                </div>
              </div>
            </div>
          </div>
          {/* Table with loading spinner */}
          <div className="border rounded-lg overflow-x-auto">
            <Table className="min-w-[700px]">
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[100px]">Subscriber ID</TableHead>
                  <TableHead>Identifier</TableHead>
                  <TableHead>Mode</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Subscribed</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableMessageRow colSpan={6}>
                  <div className="flex justify-center items-center space-x-2">
                    <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                    <span className="text-muted-foreground">
                      Loading data...
                    </span>
                  </div>
                </TableMessageRow>
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 pb-4">
        <div className="min-w-48 flex-1 space-y-1">
          <div className="flex items-center gap-2">
            <Users className="h-5 w-5 text-muted-foreground" />
            <CardTitle className="text-lg">Subscribers</CardTitle>
          </div>
          <CardDescription>
            Manage users who receive notifications about your status page
            updates
          </CardDescription>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <div className="relative w-full sm:w-auto">
            <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder="Search by email or webhook URL..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-9 sm:w-[300px]"
            />
          </div>
          <Button
            variant="outline"
            onClick={handleExportCSV}
            disabled={subscribers.length === 0}
            size="sm"
          >
            <Download className={cn("h-4 w-4 mr-2", ACTION_ICON.download)} />
            Export CSV
          </Button>
        </div>
      </CardHeader>
        <CardContent className="pt-0 space-y-6">
          <DeliveryHistory statusPageId={statusPageId} />
          {/* Stats Cards */}
        <div className="grid gap-4 md:grid-cols-3">
          <div className="p-4 border rounded-lg bg-muted/30">
            <div className="flex items-center gap-3">
              <div className="flex items-center justify-center w-10 h-10 rounded-lg bg-blue-100 dark:bg-blue-900/50">
                <Mail className="h-5 w-5 text-blue-600 dark:text-blue-400" />
              </div>
              <div>
                <div className="text-2xl font-bold">{stats.total}</div>
                <div className="text-sm text-muted-foreground">
                  Total Subscribers
                </div>
              </div>
            </div>
          </div>
          <div className="p-4 border rounded-lg bg-muted/30">
            <div className="flex items-center gap-3">
              <div className="flex items-center justify-center w-10 h-10 rounded-lg bg-success/10">
                <CheckCircle2 className="h-5 w-5 text-success" />
              </div>
              <div>
                <div className="text-2xl font-bold">{stats.verified}</div>
                <div className="text-sm text-muted-foreground">Verified</div>
              </div>
            </div>
          </div>
          <div className="p-4 border rounded-lg bg-muted/30">
            <div className="flex items-center gap-3">
              <div className="flex items-center justify-center w-10 h-10 rounded-lg bg-warning/10">
                <Clock className="h-5 w-5 text-warning" />
              </div>
              <div>
                <div className="text-2xl font-bold">{stats.pending}</div>
                <div className="text-sm text-muted-foreground">
                  Pending Verification
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Subscribers Table */}
        {sortedSubscribers.length === 0 ? (
          <DashboardEmptyState
            className="min-h-[240px]"
            icon={<Mail className="h-10 w-10" />}
            title={searchQuery ? "No subscribers found" : "No subscribers yet"}
            description={
              searchQuery
                ? "Try a different search query"
                : "Subscribers will appear here once users sign up for notifications"
            }
          />
        ) : (
          <>
            <div className="border rounded-lg overflow-x-auto">
              <Table className="min-w-[700px]">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-[100px]">Subscriber ID</TableHead>
                    <TableHead>
                      <button
                        className={cn(
                          "flex items-center gap-1 hover:bg-muted/50 -ml-3 px-3 py-1.5 rounded-md transition-colors",
                          sortColumn === "identifier" &&
                            "bg-muted font-semibold"
                        )}
                        onClick={() => handleSort("identifier")}
                      >
                        Identifier
                        {sortColumn === "identifier" &&
                        sortDirection === "asc" ? (
                          <ArrowUp className="ml-1 h-4 w-4 text-primary" />
                        ) : sortColumn === "identifier" &&
                          sortDirection === "desc" ? (
                          <ArrowDown className="ml-1 h-4 w-4 text-primary" />
                        ) : (
                          <ArrowUpDown className="ml-1 h-4 w-4 text-muted-foreground" />
                        )}
                      </button>
                    </TableHead>
                    <TableHead>
                      <button
                        className={cn(
                          "flex items-center gap-1 hover:bg-muted/50 -ml-3 px-3 py-1.5 rounded-md transition-colors",
                          sortColumn === "mode" && "bg-muted font-semibold"
                        )}
                        onClick={() => handleSort("mode")}
                      >
                        Mode
                        {sortColumn === "mode" && sortDirection === "asc" ? (
                          <ArrowUp className="ml-1 h-4 w-4 text-primary" />
                        ) : sortColumn === "mode" &&
                          sortDirection === "desc" ? (
                          <ArrowDown className="ml-1 h-4 w-4 text-primary" />
                        ) : (
                          <ArrowUpDown className="ml-1 h-4 w-4 text-muted-foreground" />
                        )}
                      </button>
                    </TableHead>
                    <TableHead>
                      <button
                        className={cn(
                          "flex items-center gap-1 hover:bg-muted/50 -ml-3 px-3 py-1.5 rounded-md transition-colors",
                          sortColumn === "status" && "bg-muted font-semibold"
                        )}
                        onClick={() => handleSort("status")}
                      >
                        Status
                        {sortColumn === "status" && sortDirection === "asc" ? (
                          <ArrowUp className="ml-1 h-4 w-4 text-primary" />
                        ) : sortColumn === "status" &&
                          sortDirection === "desc" ? (
                          <ArrowDown className="ml-1 h-4 w-4 text-primary" />
                        ) : (
                          <ArrowUpDown className="ml-1 h-4 w-4 text-muted-foreground" />
                        )}
                      </button>
                    </TableHead>
                    <TableHead>
                      <button
                        className={cn(
                          "flex items-center gap-1 hover:bg-muted/50 -ml-3 px-3 py-1.5 rounded-md transition-colors",
                          sortColumn === "createdAt" && "bg-muted font-semibold"
                        )}
                        onClick={() => handleSort("createdAt")}
                      >
                        Subscribed
                        {sortColumn === "createdAt" &&
                        sortDirection === "asc" ? (
                          <ArrowUp className="ml-1 h-4 w-4 text-primary" />
                        ) : sortColumn === "createdAt" &&
                          sortDirection === "desc" ? (
                          <ArrowDown className="ml-1 h-4 w-4 text-primary" />
                        ) : (
                          <ArrowUpDown className="ml-1 h-4 w-4 text-muted-foreground" />
                        )}
                      </button>
                    </TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody ref={bodyRef}>
                  {paginatedSubscribers.map((subscriber) => (
                    <TableRow key={subscriber.id}>
                      <TableCell>
                        <UUIDField
                          value={subscriber.id}
                          maxLength={8}
                          onCopy={() =>
                            toast.success("Subscriber ID copied to clipboard")
                          }
                        />
                      </TableCell>
                      <TableCell>
                        {subscriber.mode === "email" ? (
                          <TruncatedTextWithTooltip
                            text={subscriber.email || "-"}
                            className="font-medium"
                            maxWidth="200px"
                            maxLength={25}
                          />
                        ) : subscriber.mode === "slack" ||
                          subscriber.mode === "webhook" ? (
                          <TruncatedTextWithTooltip
                            text={subscriber.endpoint || "-"}
                            className="text-sm"
                            maxWidth="200px"
                            maxLength={30}
                          />
                        ) : (
                          <TruncatedTextWithTooltip
                            text={
                              subscriber.email || subscriber.endpoint || "-"
                            }
                            className="font-medium"
                            maxWidth="200px"
                            maxLength={25}
                          />
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center space-x-2">
                          {subscriber.mode === "email" && (
                            <>
                              <Mail className="h-4 w-4 text-blue-500" />
                              <span className="capitalize">Email</span>
                            </>
                          )}
                          {subscriber.mode === "slack" && (
                            <>
                              <Slack className="h-4 w-4 text-sky-500" />
                              <span className="capitalize">Slack</span>
                            </>
                          )}
                          {subscriber.mode === "webhook" && (
                            <>
                              <Webhook className="h-4 w-4 text-success" />
                              <span className="capitalize">Webhook</span>
                            </>
                          )}
                          {!["email", "slack", "webhook"].includes(
                            subscriber.mode
                          ) && (
                            <span className="capitalize">
                              {subscriber.mode}
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        {getSubscriberStatus(subscriber) === "quarantined" ? (
                          <Badge
                            className="bg-failure/10 text-failure"
                            title="Delivery paused after repeated failures. A successful webhook test or resubscribing re-enables it."
                          >
                            <AlertCircle className="h-3 w-3 mr-1" />
                            Quarantined
                          </Badge>
                        ) : getSubscriberStatus(subscriber) === "verified" ? (
                          <Badge className="bg-success/10 text-success">
                            <CheckCircle2 className="h-3 w-3 mr-1" />
                            Verified
                          </Badge>
                        ) : (
                          <Badge className="bg-warning/10 text-warning">
                            <Clock className="h-3 w-3 mr-1" />
                            Pending
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center w-[170px]">
                          <CalendarIcon className="mr-2 h-4 w-4 text-muted-foreground" />
                          <span>
                            {subscriber.createdAt
                              ? format(
                                  new Date(subscriber.createdAt),
                                  "MMM d, yyyy"
                                )
                              : "-"}
                          </span>
                          {subscriber.createdAt && (
                            <span className="text-muted-foreground ml-1 text-xs">
                              {format(new Date(subscriber.createdAt), "h:mm a")}
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        {canUpdate && (
                          <RowActionsMenu
                            label={`Actions for ${subscriber.email || subscriber.endpoint || "subscriber"}`}
                            busy={actionLoading === subscriber.id}
                            actions={[
                              ...(subscriber.mode === "webhook" && subscriber.verifiedAt && !subscriber.quarantinedAt
                                ? [{ label: "Rotate signing secret", icon: KeyRound, onSelect: () => setRotateSubscriberId(subscriber.id) }]
                                : []),
                              ...(!subscriber.verifiedAt
                                ? [{
                                    label: subscriber.mode === "webhook" ? "Resend challenge" : "Resend verification",
                                    icon: RefreshCw,
                                    tone: "refresh" as const,
                                    onSelect: () =>
                                      subscriber.mode === "webhook"
                                        ? handleResendWebhookVerification(subscriber.id)
                                        : handleResendVerification(subscriber.id),
                                  }]
                                : []),
                              {
                                label: "Delete",
                                icon: Trash2,
                                destructive: true,
                                onSelect: () => {
                                  setSubscriberToDelete(subscriber.id);
                                  setDeleteDialogOpen(true);
                                },
                              },
                            ]}
                          />
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            {/* Pagination Controls */}
            {sortedSubscribers.length > 0 && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-y-2 px-2">
                <div className="flex-1 text-sm text-muted-foreground">
                  Total {sortedSubscribers.length} subscribers
                </div>
                <div className="flex flex-wrap items-center gap-x-6 gap-y-2 lg:gap-x-8">
                  <div className="flex items-center space-x-2">
                    <p className="text-sm">Rows per page</p>
                    <Select
                      value={`${itemsPerPage}`}
                      onValueChange={(value) => {
                        setItemsPerPage(Number(value));
                        setCurrentPage(1);
                      }}
                    >
                      <SelectTrigger aria-label="Rows per page" className="h-8 w-[70px]">
                        <span>{itemsPerPage}</span>
                      </SelectTrigger>
                      <SelectContent side="top">
                        {pageSizeOptions(itemsPerPage).map((pageSize) => (
                          <SelectItem key={pageSize} value={`${pageSize}`}>
                            {pageSize}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex w-[100px] items-center justify-center text-sm">
                    Page {currentPage} of {totalPages}
                  </div>
                  <div className="flex items-center space-x-2">
                    <Button
                      variant="outline"
                      className="hidden h-8 w-8 p-0 lg:flex"
                      onClick={() => setCurrentPage(1)}
                      disabled={currentPage === 1}
                    >
                      <span className="sr-only">Go to first page</span>
                      <ChevronsLeft className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="outline"
                      className="h-8 w-8 p-0"
                      onClick={() =>
                        setCurrentPage(Math.max(1, currentPage - 1))
                      }
                      disabled={currentPage === 1}
                    >
                      <span className="sr-only">Go to previous page</span>
                      <ChevronLeft className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="outline"
                      className="h-8 w-8 p-0"
                      onClick={() =>
                        setCurrentPage(Math.min(totalPages, currentPage + 1))
                      }
                      disabled={currentPage === totalPages}
                    >
                      <span className="sr-only">Go to next page</span>
                      <ChevronRight className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="outline"
                      className="hidden h-8 w-8 p-0 lg:flex"
                      onClick={() => setCurrentPage(totalPages)}
                      disabled={currentPage === totalPages}
                    >
                      <span className="sr-only">Go to last page</span>
                      <ChevronsRight className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </>
        )}

        {/* Delete Confirmation Dialog */}
        <AlertDialog open={!!rotateSubscriberId} onOpenChange={(open) => { if (!open) setRotateSubscriberId(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Rotate webhook signing secret?</AlertDialogTitle>
              <AlertDialogDescription>We send a new secret to your endpoint in a verification request. Once it confirms, the previous secret stops signing deliveries and the new one is shown once. If the request fails the previous secret stays in use, so keep it until a delivery verifies with the new one.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={handleRotateSecret}>Rotate secret</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <AlertDialog open={!!rotatedSecret} onOpenChange={(open) => { if (!open) dismissSecret(); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Save your new signing secret</AlertDialogTitle>
              <AlertDialogDescription>
                {rotatedEndpoint ? <>For <span className="font-mono break-all">{rotatedEndpoint}</span>. </> : null}
                Copy this secret now. It will not be shown again.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <Input aria-label="New webhook signing secret" value={rotatedSecret ?? ""} readOnly className="font-mono" />
            <AlertDialogFooter>
              <Button variant="outline" onClick={async () => {
                try { await navigator.clipboard.writeText(rotatedSecret!); toast.success("Secret copied"); }
                catch { toast.error("Could not copy. Select and copy the secret manually."); }
              }}><Copy className={cn("mr-2 h-4 w-4", ACTION_ICON.copy)} />Copy secret</Button>
              <AlertDialogAction>Done</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove Subscriber</AlertDialogTitle>
              <AlertDialogDescription>
                Are you sure you want to remove this subscriber? They will no
                longer receive notifications and their data will be permanently
                deleted in 30 days.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={handleDelete}
                className={buttonVariants({ variant: "destructive" })}
              >
                Remove
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  );
}
