"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import {
  Archive,
  History as HistoryIcon,
  Plus,
  Search,
} from "lucide-react";
import { toast } from "sonner";

import {
  archiveSreCopilotChat,
  getSreCopilotChatMessages,
  searchSreCopilotChats,
  type SreCopilotChatHistory,
} from "@/actions/sre-ai";
import { SreAssistantUiThread } from "@/components/sre/sre-assistant-ui-thread";
import { IconChip } from "@/components/ui/icon-chip";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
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
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { TableBadge } from "@/components/ui/table-badge";
import { cn } from "@/lib/utils";
import { PageHelp } from "@/components/shared/page-help";
import { NAV } from "@/lib/nav-areas";
import { ACTION_ICON } from "@/lib/action-icons";

type SreAiConsoleProps = {
  initialHistories?: SreCopilotChatHistory[];
  initialIncidentId?: string | null;
  loadError?: string | null;
  onHistoriesChange?: (histories: SreCopilotChatHistory[]) => void;
  onRequestHistoryRefresh?: () => void;
};

function formatHistoryDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "Date unavailable";
  }

  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
  }).format(date);
}

const SEARCH_DEBOUNCE_MS = 300;

// Stable reference: an inline `[]` default would re-trigger the history-sync effect on every render.
const NO_HISTORIES: SreCopilotChatHistory[] = [];

export function SreAiConsole({
  initialHistories = NO_HISTORIES,
  initialIncidentId = null,
  loadError = null,
  onHistoriesChange,
  onRequestHistoryRefresh,
}: SreAiConsoleProps) {
  const initialHistory = initialIncidentId
    ? initialHistories.find(
        (history) => history.incidentId === initialIncidentId,
      )
    : initialHistories.find((history) => history.incidentId === null);
  const [incidentId, setIncidentId] = useState<string | null>(
    initialIncidentId ?? initialHistory?.incidentId ?? null,
  );
  const [histories, setHistories] = useState(initialHistories);
  const [historyQuery, setHistoryQuery] = useState("");
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(
    initialHistory?.conversationId ?? null,
  );
  const [activeMessages, setActiveMessages] = useState<
    SreCopilotChatHistory["messages"]
  >(initialHistory?.messages ?? []);
  const [activeHasEarlier, setActiveHasEarlier] = useState(initialHistory?.hasEarlier ?? false);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState(false);
  // Oldest row already fetched; null until a page loads, when the oldest shown message stands in for it.
  const [earlierCursor, setEarlierCursor] = useState<string | null>(null);
  // The chat on screen, so a "load earlier" reply that arrives after a switch is dropped.
  const activeConversationRef = useRef(conversationId);
  useEffect(() => {
    activeConversationRef.current = conversationId;
  }, [conversationId]);
  const earlierPages = useRef(0);
  const [searchResults, setSearchResults] = useState<SreCopilotChatHistory[] | null>(null);
  const [error, setError] = useState<string | null>(loadError);
  const [threadKey, setThreadKey] = useState(
    initialHistory?.conversationId ?? "new",
  );
  // Kept here so a remount of the same chat does not turn Live sources back on.
  const [useLiveConnectorTools, setUseLiveConnectorTools] = useState(true);
  const [isArchiving, startArchiveTransition] = useTransition();
  const [confirmingArchive, setConfirmingArchive] = useState(false);

  // Set when another tab replaced a reply in this chat: the next server history (a new `initialHistories`) replaces
  // the thread's messages, so it names saved reply ids again.
  const reloadCount = useRef(0);
  const [pendingReload, setPendingReload] = useState<{
    conversationId: string;
    staleHistories: SreCopilotChatHistory[];
    reloads: number;
  } | null>(null);
  if (pendingReload && initialHistories !== pendingReload.staleHistories) {
    const saved = initialHistories.find((history) => history.conversationId === pendingReload.conversationId);
    setPendingReload(null);
    // Only the chat that asked for the reload: a switch while the refresh was pending must not receive its messages.
    if (saved && conversationId === pendingReload.conversationId) {
      setActiveMessages(saved.messages);
      setActiveHasEarlier(saved.hasEarlier ?? false);
      setEarlierCursor(null);
      setThreadKey(`${saved.conversationId}:reload-${pendingReload.reloads}`);
    }
  }

  useEffect(() => {
    setHistories(initialHistories);
  }, [initialHistories]);

  useEffect(() => {
    onHistoriesChange?.(histories);
  }, [histories, onHistoriesChange]);

  // Messages are searched on the server (the list only holds each chat's newest messages); until
  // that answers, titles are matched locally.
  const trimmedQuery = historyQuery.trim();
  useEffect(() => {
    setSearchResults(null);
    if (trimmedQuery.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const result = await searchSreCopilotChats({ query: trimmedQuery }).catch(() => null);
      if (!cancelled && result?.success) setSearchResults(result.histories);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trimmedQuery]);

  const filteredHistories = useMemo(() => {
    if (!trimmedQuery) {
      return histories;
    }
    if (searchResults) {
      return searchResults;
    }

    const query = trimmedQuery.toLowerCase();
    return histories.filter((history) => history.title?.toLowerCase().includes(query));
  }, [histories, trimmedQuery, searchResults]);

  const startNewChat = () => {
    setPendingReload(null);
    setIsHistoryOpen(false);
    setConversationId(null);
    setActiveMessages([]);
    setActiveHasEarlier(false);
    setEarlierCursor(null);
    setError(null);
    setUseLiveConnectorTools(true);
    setThreadKey(`new-${Date.now()}`);
  };

  const handleHistoryOpenChange = (open: boolean) => {
    setIsHistoryOpen(open);
    // A chat abandoned mid-stream never reaches onConversationResolved, so the
    // server is the only place that knows about it. Refresh once per open.
    if (open && !isHistoryOpen) {
      onRequestHistoryRefresh?.();
    }
  };

  const selectHistory = (history: SreCopilotChatHistory) => {
    setPendingReload(null);
    setIsHistoryOpen(false);
    setConversationId(history.conversationId);
    setIncidentId(history.incidentId);
    // Let Next.js synchronize the URL instead of reusing its internal history markers.
    window.history.replaceState(
      null,
      "",
      history.incidentId
        ? `/copilot?incident=${history.incidentId}`
        : "/copilot",
    );
    setActiveMessages(history.messages);
    setActiveHasEarlier(history.hasEarlier ?? false);
    setEarlierCursor(null);
    setError(null);
    setUseLiveConnectorTools(true);
    setThreadKey(history.conversationId);
  };

  const loadEarlierMessages = async () => {
    const before = earlierCursor ?? activeMessages[0]?.id;
    if (!conversationId || !before || isLoadingEarlier) {
      return;
    }

    setIsLoadingEarlier(true);
    const result = await getSreCopilotChatMessages({ conversationId, before }).catch(() => null);
    setIsLoadingEarlier(false);
    if (activeConversationRef.current !== conversationId) {
      return;
    }
    if (!result?.success) {
      toast.error(result?.error ?? "Failed to load earlier messages");
      return;
    }

    // The thread owns its messages once mounted, so it is remounted with the older page in front.
    earlierPages.current += 1;
    setActiveMessages((current) => [...result.messages, ...current]);
    setActiveHasEarlier(result.hasEarlier);
    setEarlierCursor(result.cursor);
    setThreadKey(`${conversationId}:earlier-${earlierPages.current}`);
  };

  const archiveCurrentChat = () => {
    if (!conversationId || isArchiving) {
      return;
    }

    startArchiveTransition(async () => {
      const result = await archiveSreCopilotChat({ conversationId }).catch(() => ({ success: false as const, error: "Could not archive the session. Try again." }));
      setConfirmingArchive(false);
      if (!result.success) {
        toast.error(result.error);
        return;
      }

      setHistories((current) =>
        current.filter((history) => history.conversationId !== conversationId),
      );
      startNewChat();
      toast.success("Copilot session archived");
    });
  };

  const handleConversationResolved = (input: {
    conversationId: string;
    messages: SreCopilotChatHistory["messages"];
    title: string;
  }) => {
    setConversationId(input.conversationId);
    setActiveMessages(input.messages);
    setHistories((current) => {
      const withoutActive = current.filter(
        (history) => history.conversationId !== input.conversationId,
      );
      return [
        {
          conversationId: input.conversationId,
          title: input.title,
          incidentId,
          updatedAt: new Date().toISOString(),
          hasEarlier: input.conversationId === conversationId && activeHasEarlier,
          messages: input.messages,
        },
        ...withoutActive,
      ];
    });
  };

  const reloadSavedReplies = () => {
    if (!conversationId || !onRequestHistoryRefresh) return;
    reloadCount.current += 1;
    setPendingReload({ conversationId, staleHistories: initialHistories, reloads: reloadCount.current });
    onRequestHistoryRefresh();
  };

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background">
      <Sheet open={isHistoryOpen} onOpenChange={handleHistoryOpenChange}>
        <SheetContent side="right" className="w-[min(22rem,88vw)] gap-0 p-0">
          <SheetHeader className="border-b pr-12">
            <SheetTitle>Chat history</SheetTitle>
            <SheetDescription>Your saved Copilot chats</SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-3 border-b p-3">
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={historyQuery}
                onChange={(event) => setHistoryQuery(event.target.value)}
                aria-label="Search history"
                placeholder="Search history"
                className="h-9 border-0 bg-muted/40 pl-8 shadow-none"
              />
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {filteredHistories.length === 0 ? (
              <div className="px-2 py-8 text-center text-sm text-muted-foreground">
                {historyQuery.trim()
                  ? "No Copilot chats match your search."
                  : "Saved Copilot chats will appear here."}
              </div>
            ) : (
              <div className="flex flex-col gap-1">
                {filteredHistories.map((history) => {
                  const isActive = history.conversationId === conversationId;
                  return (
                    <button
                      key={history.conversationId}
                      type="button"
                      aria-current={isActive ? "page" : undefined}
                      onClick={() => selectHistory(history)}
                      className={cn(
                        "w-full rounded-xl px-3 py-2.5 text-left text-sm transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        isActive && "bg-muted ring-1 ring-border hover:bg-muted",
                      )}
                    >
                      <span className="block truncate font-medium">
                        {history.title ?? "Copilot chat"}
                      </span>
                      <span className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                        <time dateTime={history.updatedAt}>
                          {formatHistoryDate(history.updatedAt)}
                        </time>
                        {history.incidentId && (
                          <TableBadge tone="info" compact className="h-5 px-1.5">Incident</TableBadge>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </SheetContent>
      </Sheet>

      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex min-h-14 shrink-0 flex-col gap-2 border-b bg-background/95 px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <IconChip icon={NAV.copilot.icon} tone={NAV.copilot.tone} size="md" className="hidden sm:inline-flex" />
            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-2">
                <h1 className="truncate text-2xl font-semibold">Copilot</h1>
                <PageHelp page="copilot" />
                {incidentId && <TableBadge tone="info" compact>Incident</TableBadge>}
              </div>
              <p className="truncate text-sm text-muted-foreground">
                {incidentId
                  ? "Scoped to this incident. Answers cite saved evidence."
                  : "Ask about your monitors, runs, incidents and services."}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label="History"
              aria-expanded={isHistoryOpen}
              onClick={() => handleHistoryOpenChange(true)}
            >
              <HistoryIcon className="hidden h-4 w-4 sm:block" />
              <span aria-hidden="true" className="inline">
                History
              </span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={startNewChat}
              aria-label="New chat"
            >
              <Plus className="hidden h-4 w-4 sm:block" />
              <span className="inline">New chat</span>
            </Button>
            {conversationId && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Archive chat"
                onClick={() => setConfirmingArchive(true)}
                disabled={isArchiving}
              >
                {isArchiving ? (
                  <Spinner className="h-4 w-4" />
                ) : (
                  <Archive className={`hidden h-4 w-4 sm:block ${ACTION_ICON.archive}`} />
                )}
                <span className="inline">Archive</span>
              </Button>
            )}
          </div>
        </header>

        {error && (
          <div className="shrink-0 px-3 pt-3 sm:px-5">
            <Alert variant="destructive">
              <AlertTitle>Copilot unavailable</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          </div>
        )}

        <section className="relative min-h-0 flex-1 overflow-hidden">
          {conversationId && activeHasEarlier && (
            <div className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="pointer-events-auto bg-background shadow-sm dark:bg-background dark:hover:bg-accent"
                onClick={loadEarlierMessages}
                disabled={isLoadingEarlier}
              >
                {isLoadingEarlier && <Spinner className="mr-2 h-4 w-4" />}
                Load earlier messages
              </Button>
            </div>
          )}
          <SreAssistantUiThread
            key={threadKey}
            conversationId={conversationId}
            incidentId={incidentId}
            initialMessages={activeMessages}
            onConversationResolved={handleConversationResolved}
            onClearError={() => setError(null)}
            onError={setError}
            onReplyReplaced={reloadSavedReplies}
            initialUseLiveConnectorTools={useLiveConnectorTools}
            onUseLiveConnectorToolsChange={setUseLiveConnectorTools}
            onReplyKept={() => {
              if (!conversationId) return;
              // `activeMessages` normally still ends with the earlier reply: remount the thread on it. A reply saved with
              // only the server's own explanation is not in it.
              if (activeMessages.at(-1)?.role !== "assistant") return reloadSavedReplies();
              reloadCount.current += 1;
              setThreadKey(`${conversationId}:reload-${reloadCount.current}`);
            }}
          />
        </section>
        <footer className="shrink-0 border-t px-3 py-2 text-center text-xs text-muted-foreground sm:px-5">
          <Link
            href={incidentId ? `/incidents/${incidentId}` : "/incidents"}
            className="rounded-sm underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {incidentId
              ? "Back to incident"
              : "Open an incident to ask about its evidence"}
          </Link>
        </footer>
      </main>
      <AlertDialog
        open={confirmingArchive}
        // Escape or an outside click must not close it while the archive request is running.
        onOpenChange={(open) => !open && !isArchiving && setConfirmingArchive(false)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Archive chat?</AlertDialogTitle>
            <AlertDialogDescription>
              The chat leaves your history and cannot be continued. It is archived, not deleted.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isArchiving}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                // Stay open until the request finishes so the spinner and any error are visible.
                event.preventDefault();
                archiveCurrentChat();
              }}
              disabled={isArchiving}
            >
              {isArchiving && <Spinner className="mr-2 h-4 w-4" />}
              Archive
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
