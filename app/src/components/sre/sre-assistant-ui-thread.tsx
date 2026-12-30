"use client";

import { useImpersonationStatus } from "@/hooks/use-impersonation-status";
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { UIMessage } from "ai";
import {
  AssistantRuntimeProvider,
  AuiIf,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  ActionBarPrimitive,
  BranchPickerPrimitive,
  unstable_useComposerInput,
  useAuiState,
  useMessagePartText,
} from "@assistant-ui/react";
import {
  AssistantChatTransport,
  useChatRuntime,
} from "@assistant-ui/react-ai-sdk";
import {
  Sparkles,
  ChevronDown,
  Loader2,
  PencilLine,
  Send,
  ShieldCheck,
  RefreshCw,
  Copy,
  BarChart3,
  Search,
  CheckCircle2,
  Lock,
  AlertCircle,
  CircleSlash,
} from "lucide-react";

import type { SreCopilotChatHistory } from "@/actions/sre-ai";
import { DashboardEmptyState } from "@/components/dashboard/dashboard-empty-state";
import { IconTile, type IconTone } from "@/components/sre/incidents/incident-ui";
import { CopilotChatHelp } from "@/components/sre/sre-copilot-chat-help";
import {
  formatCopilotError,
  getQuickRepliesForAssistantText,
} from "@/components/sre/sre-generative-ui";
import { SreMessageContent } from "@/components/sre/sre-message-content";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { TableBadge } from "@/components/ui/table-badge";
import { UserAvatar } from "@/components/ui/user-cell";
import { useProjectContext } from "@/hooks/use-project-context";
import { canProposeSreCopilotActions, canUseSreLiveConnectors } from "@/lib/rbac/permissions-client";
import { extractCitations, parseCitations, type SreChatCitation } from "@/lib/sre/chat-citations";
import {
  extractToolActivity,
  parseToolActivity,
  settleToolActivity,
  summarizeToolActivity,
  toolProgressLabel,
  type SreToolActivity,
} from "@/lib/sre/chat-activity";
import { ACTION_ONLY_REPLY, extractActionIds, parseActionIds } from "@/lib/sre/chat-action-ids";
import { regenerationIsEmpty } from "@/lib/sre/copilot-regeneration";
import { CopilotActionCard } from "@/components/sre/sre-copilot-action-card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useSession } from "@/utils/auth-client";
import { ACTION_ICON } from "@/lib/action-icons";

const SRE_COPILOT_MESSAGE_MAX_LENGTH = 4000;

// Violet marks AI identity across the SRE pages: the Copilot avatar keeps it, labels and buttons stay neutral.
const ASSISTANT_AVATAR =
  "mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-violet-500/20 bg-violet-500/10 text-violet-600 dark:text-violet-400";
const STARTER_TONES: IconTone[] = ["sky", "blue", "amber", "emerald"];

const STANDALONE_STARTERS = [
  {
    label: "What is failing right now?",
    prompt: "Which monitors are not up, and which test runs failed in the last 24 hours?",
  },
  {
    label: "Summarise open incidents",
    prompt: "Summarise the open incidents in this project, newest first, with severity and service.",
  },
  {
    label: "Which jobs failed this week?",
    prompt: "Which jobs had failed runs in the last 7 days? For each, give the latest error and link the run.",
  },
  {
    label: "Triage a service issue",
    prompt: "Help me triage this service issue: ",
  },
] as const;

export const INCIDENT_STARTERS = [
  {
    label: "What changed before this started?",
    prompt:
      "What changed before this incident started? Check deployments, config changes and alerts around the start time, and cite the evidence you rely on.",
  },
  {
    label: "Have we seen this before?",
    prompt:
      "Have we seen this before? Check similar past incidents and say how closely they match and what resolved them.",
  },
  {
    label: "What should I check next?",
    prompt:
      "What should I check next? List the next read-only checks in priority order and what each result would confirm or rule out.",
  },
] as const;

export type SreAssistantUiMessageMetadata = {
  conversationId?: string;
  assistantMessageId?: string;
  modelId?: string;
  /** Evidence a saved reply cites (a live reply reads its own tool results instead). */
  citations?: SreChatCitation[];
  /** Copilot actions a saved reply proposed (a live reply reads its own tool results instead). */
  actions?: string[];
};

export type SreAssistantUiMessage = UIMessage<SreAssistantUiMessageMetadata>;

type SreAssistantUiThreadProps = {
  conversationId: string | null;
  incidentId?: string | null;
  initialMessages: SreCopilotChatHistory["messages"];
  onConversationResolved: (input: {
    conversationId: string;
    messages: SreCopilotChatHistory["messages"];
    title: string;
  }) => void;
  onClearError: () => void;
  onError: (message: string) => void;
  /** The reply this chat names was replaced in another tab; reload the saved replies and their ids. */
  onReplyReplaced?: () => void;
  /** A regeneration produced nothing, so the earlier reply stays saved; show it again. */
  onReplyKept?: () => void;
  /** The chat's Live sources choice, kept by the parent because it remounts this thread to show other messages. */
  initialUseLiveConnectorTools?: boolean;
  onUseLiveConnectorToolsChange?: (enabled: boolean) => void;
};

/** Error code the chat route returns when the reply to regenerate was replaced elsewhere. */
const REPLY_REPLACED_CODE = "reply_replaced";

export function isReplyReplacedError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  try {
    return (JSON.parse(message) as { code?: unknown }).code === REPLY_REPLACED_CODE;
  } catch {
    return false;
  }
}

type IdHolder = {
  get: () => string | undefined;
  set: (id: string) => void;
  /** Whether the request in flight regenerates a reply. */
  regenerating: boolean;
};

function createIdHolder(initial: string | undefined): IdHolder {
  let id = initial;
  return { get: () => id, set: (next) => { id = next; }, regenerating: false };
}

type SendRequestOptions = {
  id: string;
  messages: unknown[];
  trigger: string;
  messageId: string | undefined;
  requestMetadata: unknown;
  body: Record<string, unknown> | undefined;
};

/** Same body the transport builds by default, plus the regenerated reply's id when the SDK omits it. */
function buildSendRequest(
  options: SendRequestOptions,
  lastAssistant: IdHolder,
) {
  lastAssistant.regenerating = options.trigger === "regenerate-message";
  return {
    body: {
      ...options.body,
      id: options.id,
      messages: options.messages,
      trigger: options.trigger,
      messageId:
        options.messageId ??
        (options.trigger === "regenerate-message" ? lastAssistant.get() : undefined),
      metadata: options.requestMetadata,
    },
  };
}

export function historyMessagesToUiMessages(
  messages: SreCopilotChatHistory["messages"],
): SreAssistantUiMessage[] {
  return messages.map((message) => ({
    id: message.id,
    role: message.role,
    metadata:
      message.modelId || message.citations?.length || message.activity?.length || message.actions?.length
        ? {
            ...(message.modelId ? { modelId: message.modelId } : {}),
            ...(message.citations?.length ? { citations: message.citations } : {}),
            ...(message.activity?.length ? { activity: message.activity } : {}),
            ...(message.actions?.length ? { actions: message.actions } : {}),
          }
        : undefined,
    parts: [
      {
        type: "text",
        text: message.interrupted
          ? `${message.content}\n\n${INTERRUPTED_NOTICE}`
          : message.content,
      },
    ],
  }));
}

function textFromUiMessage(message: SreAssistantUiMessage) {
  return message.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();
}

function textFromThreadMessage(message: {
  content?: unknown;
  parts?: unknown;
}) {
  const parts = Array.isArray(message.parts)
    ? message.parts
    : Array.isArray(message.content)
      ? message.content
      : [];

  return parts
    .flatMap((part) => {
      if (typeof part !== "object" || part === null) {
        return [];
      }

      const record = part as Record<string, unknown>;
      return record.type === "text" && typeof record.text === "string"
        ? [record.text]
        : [];
    })
    .join("\n")
    .trim();
}

export function uiMessagesToHistoryMessages(
  messages: SreAssistantUiMessage[],
): SreCopilotChatHistory["messages"] {
  return messages.flatMap((message) => {
    if (message.role !== "user" && message.role !== "assistant") {
      return [];
    }

    // A live reply with only an action card has no text; the server saves it with this one.
    const content = textFromUiMessage(message) || (message.role === "assistant" && messageActionIds(message).length ? ACTION_ONLY_REPLY : "");
    if (!content) {
      return [];
    }

    return [
      {
        id: message.metadata?.assistantMessageId ?? message.id,
        role: message.role,
        content,
        modelId: message.metadata?.modelId ?? null,
        ...(message.role === "assistant" ? citationsField(messageCitations(message, content)) : {}),
        ...(message.role === "assistant" ? activityField(messageActivity(message)) : {}),
        ...(message.role === "assistant" ? actionsField(messageActionIds(message)) : {}),
      },
    ];
  });
}

function citationsField(citations: SreChatCitation[]) {
  return citations.length ? { citations } : {};
}

/** Saved citations, plus any the reply's own tool results provide (a live reply has no saved ones yet). */
function messageCitations(message: { metadata?: unknown; parts?: unknown; content?: unknown }, text: string) {
  const metadata = message.metadata as { citations?: unknown; custom?: { citations?: unknown } } | undefined;
  const saved = metadata?.custom?.citations ?? metadata?.citations;
  const fromTools = extractCitations(message.parts ?? message.content, text);
  const merged = new Map<string, SreChatCitation>();
  for (const item of [...parseCitations(saved), ...fromTools]) merged.set(item.id, item);
  return [...merged.values()];
}

function actionsField(actions: string[]) {
  return actions.length ? { actions } : {};
}

/** Proposals in the reply's own tool results while it streams; the saved ids after a reload. */
function messageActionIds(message: { metadata?: unknown; parts?: unknown; content?: unknown }) {
  const live = extractActionIds(message.parts ?? message.content);
  if (live.length) return live;
  const metadata = message.metadata as { actions?: unknown; custom?: { actions?: unknown } } | undefined;
  return parseActionIds(metadata?.custom?.actions ?? metadata?.actions);
}

function LiveActionCards() {
  const message = useAuiState((state) => state.message);
  const ids = useMemo(() => messageActionIds(message), [message]);
  // Keyed by a string so a streaming message does not re-mount the cards on every chunk.
  const key = ids.join(",");
  return key ? <div>{key.split(",").map((id) => <CopilotActionCard key={id} id={id} />)}</div> : null;
}

function activityField(activity: SreToolActivity[]) {
  return activity.length ? { activity } : {};
}

/** The reply's own tool calls while it streams; the saved rows after a reload. */
function messageActivity(message: { metadata?: unknown; parts?: unknown; content?: unknown }) {
  const live = extractToolActivity(message.parts ?? message.content);
  if (live.length) return live;
  const metadata = message.metadata as { activity?: unknown; custom?: { activity?: unknown } } | undefined;
  return parseToolActivity(metadata?.custom?.activity ?? metadata?.activity);
}

const ACTIVITY_STATUS: Record<SreToolActivity["status"], { icon: typeof CheckCircle2; className: string; text: (row: SreToolActivity) => string }> = {
  running: { icon: Loader2, className: "animate-spin text-muted-foreground", text: () => "Checking" },
  stopped: { icon: CircleSlash, className: "text-muted-foreground", text: () => "Stopped" },
  done: { icon: CheckCircle2, className: "text-emerald-600 dark:text-emerald-400", text: (row) => (row.count === undefined ? "Read" : `${row.count}${row.more ? "+" : ""} found`) },
  forbidden: { icon: Lock, className: "text-amber-600 dark:text-amber-400", text: () => "Your role can't view this" },
  not_found: { icon: CircleSlash, className: "text-muted-foreground", text: () => "Not found" },
  error: { icon: AlertCircle, className: "text-red-600 dark:text-red-400", text: () => "Could not read" },
};

/** One collapsed line naming what the reply read; expands to a row per lookup. */
export function ToolActivityLine({ rows }: { rows: SreToolActivity[] }) {
  const [open, setOpen] = useState(false);
  if (!rows.length) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mb-2">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex max-w-full items-center gap-1.5 rounded-md text-left text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{summarizeToolActivity(rows)}</span>
          <ChevronDown className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden="true" />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="mt-2 divide-y rounded-lg border bg-muted/30 text-xs" aria-label="Lookups for this answer">
          {rows.map((row, index) => {
            const status = ACTIVITY_STATUS[row.status];
            const Icon = status.icon;
            return (
              <li key={index} className="flex items-center gap-2 px-3 py-1.5">
                <Icon className={`h-3.5 w-3.5 shrink-0 ${status.className}`} aria-hidden="true" />
                <span className="font-medium text-foreground">{row.label}</span>
                {row.detail ? <span className="min-w-0 truncate text-muted-foreground">{row.detail}</span> : null}
                <span className="ml-auto shrink-0 text-muted-foreground">{status.text(row)}</span>
              </li>
            );
          })}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

function LiveToolActivity() {
  const message = useAuiState((state) => state.message);
  const replyRunning = useAuiState((state) => state.message.status?.type === "running");
  const rows = useMemo(() => settleToolActivity(messageActivity(message), replyRunning), [message, replyRunning]);
  return <ToolActivityLine rows={rows} />;
}

function AssistantTextPart() {
  const part = useMessagePartText();
  const message = useAuiState((state) => state.message);
  // User text is never rewritten into citations.
  const citations = useMemo(
    () => (message.role === "assistant" ? messageCitations(message, part.text) : undefined),
    [message, part.text],
  );
  return <SreMessageContent content={part.text} isStreaming={part.status.type === "running"} citations={citations} />;
}

const INTERRUPTED_NOTICE = "Reply was interrupted.";
export const LENGTH_NOTICE = "This answer reached its length limit. Ask Copilot to continue.";

/** Marks a live reply that was stopped, like the saved one shows after a reload. */
export function InterruptedNotice({
  status,
  interrupted = false,
  lengthLimited = false,
}: {
  status?: { type: string; reason?: string };
  /** The server ended the reply (time budget or abort) and said so in the message metadata. */
  interrupted?: boolean;
  /** The server said the answer used its whole output budget (assistant-ui does not report this as a status). */
  lengthLimited?: boolean;
}) {
  // The model used its whole answer length: say so, so a cut-off table is not read as complete.
  if (lengthLimited) {
    return <p className="mt-2 whitespace-pre-wrap">{LENGTH_NOTICE}</p>;
  }
  if (!interrupted && !(status?.type === "incomplete" && status.reason === "cancelled")) return null;
  return <p className="mt-2 whitespace-pre-wrap">{INTERRUPTED_NOTICE}</p>;
}

function LiveInterruptedNotice() {
  const status = useAuiState((state) => state.message.status);
  const interrupted = useAuiState(
    (state) => state.message.metadata?.custom?.interrupted === true,
  );
  const lengthLimited = useAuiState(
    (state) => state.message.metadata?.custom?.lengthLimited === true,
  );
  return <InterruptedNotice status={status} interrupted={interrupted} lengthLimited={lengthLimited} />;
}

const NoToolPart = () => null;

function AssistantMessage() {
  return (
    <MessagePrimitive.Root
      className="group mb-5 flex gap-3"
      aria-label="Copilot message"
    >
      <div aria-hidden="true" className={ASSISTANT_AVATAR}>
        <Sparkles className="h-4 w-4" />
      </div>
      <div className="min-w-0 flex-1 rounded-2xl border bg-background px-4 py-3 text-sm leading-6 shadow-sm">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <TableBadge tone="slate" compact>Copilot</TableBadge>
        </div>
        <LiveToolActivity />
        {/* Tool calls show as the activity line above, not inline between steps. */}
        <MessagePrimitive.Content components={{ Text: AssistantTextPart, tools: { Override: NoToolPart } }} />
        <LiveActionCards />
        <LiveInterruptedNotice />
        <ActionBarPrimitive.Root
          hideWhenRunning
          className="mt-2 flex items-center gap-2"
        >
          {/* The request names the newest reply (see buildSendRequest), so an older one must not offer it. */}
          <AuiIf condition={(state) => state.message.isLast}>
            <ActionBarPrimitive.Reload asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Regenerate response"
                title="Regenerate response"
                className="h-6 w-6 text-muted-foreground hover:text-foreground"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${ACTION_ICON.refresh}`} />
              </Button>
            </ActionBarPrimitive.Reload>
          </AuiIf>
          <ActionBarPrimitive.Copy asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Copy response"
              title="Copy response"
              className="h-6 w-6 text-muted-foreground hover:text-foreground"
            >
              <Copy className={`h-3.5 w-3.5 ${ACTION_ICON.copy}`} />
            </Button>
          </ActionBarPrimitive.Copy>
        </ActionBarPrimitive.Root>
        <BranchPickerPrimitive.Root
          hideWhenSingleBranch
          className="mt-2 flex w-fit items-center gap-1 rounded border bg-muted/50 px-1 py-0.5 text-xs text-muted-foreground"
        >
          <BranchPickerPrimitive.Previous aria-label="Previous response" className="rounded-sm hover:bg-background p-0.5 transition-colors" />
          <span className="font-medium">
            <BranchPickerPrimitive.Number /> / <BranchPickerPrimitive.Count />
          </span>
          <BranchPickerPrimitive.Next aria-label="Next response" className="rounded-sm hover:bg-background p-0.5 transition-colors" />
        </BranchPickerPrimitive.Root>
      </div>
    </MessagePrimitive.Root>
  );
}

function UserMessage() {
  const user = useSession().data?.user;
  return (
    <MessagePrimitive.Root
      className="group mb-5 flex justify-end gap-3"
      aria-label="User message"
    >
      <div className="max-w-[82%] rounded-2xl rounded-tr-md border border-sky-500/20 bg-sky-500/5 px-4 py-3 text-sm leading-6 text-foreground shadow-sm sm:max-w-[62%]">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <TableBadge tone="info" compact>You</TableBadge>
        </div>
        <MessagePrimitive.Content components={{ Text: AssistantTextPart }} />
        <BranchPickerPrimitive.Root
          hideWhenSingleBranch
          className="mt-2 ml-auto flex w-fit items-center gap-1 rounded border bg-background/50 px-1 py-0.5 text-xs text-muted-foreground"
        >
          <BranchPickerPrimitive.Previous aria-label="Previous response" className="rounded-sm hover:bg-background p-0.5 transition-colors" />
          <span className="font-medium">
            <BranchPickerPrimitive.Number /> / <BranchPickerPrimitive.Count />
          </span>
          <BranchPickerPrimitive.Next aria-label="Next response" className="rounded-sm hover:bg-background p-0.5 transition-colors" />
        </BranchPickerPrimitive.Root>
      </div>
      <UserAvatar name={user?.name || user?.email || "You"} userId={user?.id} image={user?.image} allowExternalImage className="mt-1 h-8 w-8 border shadow-sm" />
    </MessagePrimitive.Root>
  );
}

/** What Copilot is doing before any answer text appears; empty once text streams (the text is the progress). */
/**
 * The banner for a reply that ended without text or was cut off. A stop shows the interrupted notice and an error has already shown
 * its own message (quota, rate limit, replaced reply), so only a lost connection or a reply that simply came back
 * empty get one here.
 */
export function emptyCopilotReplyError(finish: { hasText: boolean; isAbort: boolean; isError: boolean; isDisconnect: boolean; finished?: boolean }) {
  if (finish.isAbort) return null;
  // The SDK marks a dropped connection as an error too; this replaces the browser's raw "Failed to fetch" or "network error".
  // Lost after the model had finished: the whole answer arrived.
  if (finish.isDisconnect && finish.hasText && !finish.finished) return "The connection to Copilot was lost, so this answer is not complete. Try again.";
  if (finish.hasText) return null;
  if (finish.isDisconnect) return "The connection to Copilot was lost before it answered. Check your connection and try again.";
  if (finish.isError) return null;
  return "Copilot could not complete the read-only check. No failed integration result was treated as evidence.";
}

export function thinkingLabel(messages: ReadonlyArray<{ role: string; content?: unknown; parts?: unknown }>) {
  const last = messages.at(-1);
  if (!last || last.role !== "assistant") return "Reading your question…";
  if (textFromThreadMessage(last)) return "";
  const parts = (Array.isArray(last.parts) ? last.parts : Array.isArray(last.content) ? last.content : []) as Array<Record<string, unknown>>;
  // Lookups finish in milliseconds and the model then takes seconds to write, so the newest lookup keeps naming the wait.
  // A lookup still running (parallel calls) wins over one that already finished.
  const calls = [...parts].reverse().filter((part) => part.type === "tool-call" && typeof part.toolName === "string");
  const latest = calls.find((part) => part.result === undefined) ?? calls[0];
  if (latest) return toolProgressLabel(latest.toolName as string, latest.result !== undefined);
  return "Preparing the answer…";
}

function AssistantThinking() {
  const label = useAuiState((state) => (state.thread.isRunning ? thinkingLabel(state.thread.messages) : ""));
  if (!label) return null;
  return (
    <ThreadPrimitive.If running>
      <div
        role="status"
        aria-live="polite"
        className="mx-auto flex w-full max-w-4xl gap-3"
      >
        <div aria-hidden="true" className={ASSISTANT_AVATAR}>
          <Sparkles className="h-4 w-4" />
        </div>
        <div className="flex-1 rounded-2xl border border-dashed bg-muted/30 px-4 py-3 text-sm leading-6">
          <div className="flex flex-wrap items-center gap-2">
            <TableBadge tone="slate" compact>Copilot</TableBadge>
            <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
            <span className="text-sm text-muted-foreground">{label}</span>
          </div>
        </div>
      </div>
    </ThreadPrimitive.If>
  );
}

function EmptyThread({
  incidentId,
  onClearError,
}: {
  incidentId: string | null;
  onClearError: () => void;
}) {
  const composer = unstable_useComposerInput();
  const starters = incidentId ? INCIDENT_STARTERS : STANDALONE_STARTERS;

  return (
    <ThreadPrimitive.Empty>
      <div className="flex w-full min-w-0 flex-col">
        <div className="mx-auto flex w-full min-h-[inherit] max-w-2xl flex-col justify-center p-3">
          <DashboardEmptyState
            icon={<IconTile icon={Sparkles} tone="violet" className="size-14 rounded-xl [&_svg]:size-7" />}
            title={
              incidentId
                ? "Ask about this incident"
                : "What do you need to investigate?"
            }
            description={
              incidentId
                ? "Answers use this incident's saved evidence and cite it. Pick a question or ask your own."
                : "Ask about your monitors, tests, runs and incidents, a service, or a symptom. Copilot reads your project and available sources and suggests next steps."
            }
            className="min-h-[320px]"
            action={
              <div className="mt-5 flex w-full flex-col gap-2">
                {starters.map((starter, index) => (
                  <Button
                    key={starter.label}
                    type="button"
                    variant="outline"
                    onClick={() => {
                      onClearError();
                      composer.setText(starter.prompt);
                    }}
                    className="h-auto justify-start rounded-xl px-3 py-2 text-left text-sm font-normal whitespace-normal bg-background"
                  >
                    <IconTile icon={PencilLine} tone={STARTER_TONES[index % STARTER_TONES.length]} />
                    <span className="min-w-0">{starter.label}</span>
                  </Button>
                ))}
              </div>
            }
          />
        </div>
      </div>
    </ThreadPrimitive.Empty>
  );
}

function SreFollowUpSuggestions({
  onClearError,
  onUseLiveConnectorToolsChange,
}: {
  onClearError: () => void;
  onUseLiveConnectorToolsChange: (enabled: boolean) => void;
}) {
  const composer = unstable_useComposerInput();
  const latestAssistantText = useAuiState((state) => {
    const messages = state.thread.messages;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role === "assistant") {
        return textFromThreadMessage(message);
      }
    }

    return "";
  });
  const isRunning = useAuiState((state) => state.thread.isRunning);
  const replies = latestAssistantText
    ? getQuickRepliesForAssistantText(latestAssistantText)
    : [];

  if (isRunning || !latestAssistantText || replies.length === 0) {
    return null;
  }

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-wrap gap-2">
      {replies.map((reply) => (
        <Button
          key={reply.label}
          type="button"
          variant="outline"
          size="sm"
          className="h-auto rounded-full px-3 py-1.5 text-xs font-normal"
          onClick={() => {
            onClearError();
            if (reply.disableLiveConnectors) {
              onUseLiveConnectorToolsChange(false);
            }
            composer.setText(reply.prompt);
          }}
        >
          {/* A neutral icon says what the reply will do; a green check read as "already done". */}
          {reply.intent === "check" ? (
            <Search className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          ) : reply.intent === "chart" ? (
            <BarChart3 className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          ) : null}
          {reply.label}
        </Button>
      ))}
    </div>
  );
}

function SreComposer({
  incidentId,
  useLiveConnectorTools,
  canUseLiveConnectors,
  onUseLiveConnectorToolsChange,
  onClearError,
}: {
  incidentId: string | null;
  useLiveConnectorTools: boolean;
  canUseLiveConnectors: boolean;
  onUseLiveConnectorToolsChange: (enabled: boolean) => void;
  onClearError: () => void;
}) {
  const composer = unstable_useComposerInput();
  const impersonation = useImpersonationStatus();
  const userRole = useProjectContext().currentProject?.userRole;
  // The server never proposes changes while impersonating, so the badge waits for a known, non-impersonating session.
  const canProposeActions = impersonation.isKnown && !impersonation.isImpersonating && canProposeSreCopilotActions(userRole);

  function sendComposerMessage() {
    const messageText = composer.value.trim();
    if (!messageText) {
      return;
    }

    onClearError();
    composer.send();
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    sendComposerMessage();
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      sendComposerMessage();
    }
  }

  return (
    <div className="mx-auto w-full max-w-4xl rounded-2xl">
      <ComposerPrimitive.Root
        onSubmit={handleSubmit}
        className="relative flex w-full flex-col rounded-2xl border bg-background px-4 py-3 shadow-sm"
      >
        <div className="relative">
          <textarea
            value={composer.value}
            disabled={composer.isDisabled}
            aria-label="Message Copilot"
            onChange={(event) => composer.setText(event.target.value)}
            onKeyDown={handleInputKeyDown}
            maxLength={SRE_COPILOT_MESSAGE_MAX_LENGTH}
            placeholder={
              incidentId
                ? "Ask about this incident or its evidence..."
                : "Describe a symptom or paste evidence..."
            }
            rows={1}
            className="w-full field-sizing-content max-h-44 min-h-10 resize-none border-0 bg-transparent text-sm leading-6 outline-none placeholder:text-muted-foreground focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3 border-t pt-2">
          <div className="flex-auto text-xs text-muted-foreground">
            <span className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-1 text-emerald-700 dark:text-emerald-300">
              <ShieldCheck className="h-3.5 w-3.5" />
              {canProposeActions ? "Asks before changes" : "Read-only"}
            </span>
            {/* The textarea stops at the limit; say so before a paste is cut silently. */}
            {composer.value.length >= SRE_COPILOT_MESSAGE_MAX_LENGTH * 0.9 ? (
              <span className={`ml-2 tabular-nums ${composer.value.length >= SRE_COPILOT_MESSAGE_MAX_LENGTH ? "text-destructive" : ""}`} aria-live="polite">
                {composer.value.length.toLocaleString("en-US")} / {SRE_COPILOT_MESSAGE_MAX_LENGTH.toLocaleString("en-US")} characters
              </span>
            ) : null}
          </div>
          {canUseLiveConnectors ? (
            <div className="flex shrink-0 items-center gap-2">
              <Switch
                id="copilot-live-connectors"
                checked={useLiveConnectorTools}
                onCheckedChange={onUseLiveConnectorToolsChange}
                aria-describedby="copilot-live-connectors-description"
                disabled={composer.isDisabled}
              />
              <Label htmlFor="copilot-live-connectors" className="text-xs">
                Live sources
              </Label>
              <span
                id="copilot-live-connectors-description"
                className="sr-only"
              >
                Allow this chat to query configured read-only integrations.
              </span>
            </div>
          ) : null}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <CopilotChatHelp />
            <ThreadPrimitive.If running>
              <ComposerPrimitive.Cancel asChild>
                <Button type="button" variant="outline" size="sm">
                  Stop
                </Button>
              </ComposerPrimitive.Cancel>
            </ThreadPrimitive.If>
            <ThreadPrimitive.If running={false}>
              <Button type="submit" size="sm" disabled={!composer.canSend}>
                Send
                <Send className="h-4 w-4" />
              </Button>
            </ThreadPrimitive.If>
          </div>
        </div>
      </ComposerPrimitive.Root>
    </div>
  );
}

export function SreThread({
  incidentId,
  useLiveConnectorTools,
  canUseLiveConnectors,
  onUseLiveConnectorToolsChange,
  onClearError,
}: {
  incidentId: string | null;
  useLiveConnectorTools: boolean;
  canUseLiveConnectors: boolean;
  onUseLiveConnectorToolsChange: (enabled: boolean) => void;
  onClearError: () => void;
}) {
  return (
    <ThreadPrimitive.Root className="flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden bg-muted/5">
      <ThreadPrimitive.Viewport
        autoScroll
        scrollToBottomOnRunStart
        scrollToBottomOnInitialize
        className="min-h-0 w-full min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-3 py-5 [scrollbar-width:none] sm:px-5 [&::-webkit-scrollbar]:hidden"
      >
        <EmptyThread incidentId={incidentId} onClearError={onClearError} />
        <div className="mx-auto flex w-full min-w-0 max-w-4xl flex-col">
          <ThreadPrimitive.Messages>
            {({ message }) => {
              if (message.role === "user") return <UserMessage />;
              if (message.role === "assistant") return <AssistantMessage />;
              return null;
            }}
          </ThreadPrimitive.Messages>
          <AssistantThinking />
          <SreFollowUpSuggestions
            onClearError={onClearError}
            onUseLiveConnectorToolsChange={onUseLiveConnectorToolsChange}
          />
        </div>
        <ThreadPrimitive.ScrollToBottom asChild>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="sticky bottom-3 z-10 ml-auto mt-4 flex rounded-full shadow-sm disabled:hidden"
          >
            <ChevronDown className="h-4 w-4" />
            Jump to latest
          </Button>
        </ThreadPrimitive.ScrollToBottom>
      </ThreadPrimitive.Viewport>
      <div className="w-full min-w-0 shrink-0 border-t bg-background/95 px-3 py-3 sm:px-5">
        <SreComposer
          incidentId={incidentId}
          useLiveConnectorTools={useLiveConnectorTools}
          canUseLiveConnectors={canUseLiveConnectors}
          onUseLiveConnectorToolsChange={onUseLiveConnectorToolsChange}
          onClearError={onClearError}
        />
      </div>
    </ThreadPrimitive.Root>
  );
}

export function SreAssistantUiThread({
  conversationId,
  incidentId = null,
  initialMessages,
  onConversationResolved,
  onClearError,
  onError,
  onReplyReplaced,
  onReplyKept,
  initialUseLiveConnectorTools = true,
  onUseLiveConnectorToolsChange,
}: SreAssistantUiThreadProps) {
  const { currentProject } = useProjectContext();
  const canUseLiveConnectors = canUseSreLiveConnectors(
    currentProject?.userRole,
  );
  const [useLiveConnectorTools, setUseLiveConnectorTools] = useState(initialUseLiveConnectorTools);
  const uiMessages = useMemo(
    () => historyMessagesToUiMessages(initialMessages),
    [initialMessages],
  );
  const [lastAssistant] = useState(() =>
    createIdHolder(uiMessages.findLast((message) => message.role === "assistant")?.id),
  );
  const transport = useMemo(
    () =>
      new AssistantChatTransport<SreAssistantUiMessage>({
        api: "/api/sre/chat/assistant-ui",
        body: {
          conversationId,
          incidentId,
          useLiveConnectorTools: useLiveConnectorTools && canUseLiveConnectors,
        },
        // Regenerate trims the reply from `messages` and passes no id, so name it from the
        // last reply we saw (its id is the stored row id) or the loaded history.
        prepareSendMessagesRequest: (options) => buildSendRequest(options, lastAssistant),
      }),
    [conversationId, incidentId, useLiveConnectorTools, canUseLiveConnectors, lastAssistant],
  );
  // Set false on unmount (New chat / history switch / archive remount this component)
  // so a late stream can neither keep running nor write into the next thread.
  const isActiveRef = useRef(true);
  const runtime = useChatRuntime<SreAssistantUiMessage>({
    id: conversationId ?? undefined,
    messages: uiMessages,
    transport,
    onError: (error) => {
      onError(formatCopilotError(error));
      if (isReplyReplacedError(error)) onReplyReplaced?.();
    },
    onFinish: ({ message, messages, isAbort, isError, isDisconnect, finishReason }) => {
      // An empty regeneration is not stored and the replaced reply stays, so keep naming that reply.
      const emptyRegeneration =
        lastAssistant.regenerating &&
        regenerationIsEmpty({ text: textFromUiMessage(message), actionCount: messageActionIds(message).length, ended: isAbort || isError, finishReason });
      if (message.role === "assistant" && !emptyRegeneration) lastAssistant.set(message.id);
      if (!isActiveRef.current) {
        return;
      }
      const emptyReplyError = emptyCopilotReplyError({ hasText: message.role !== "assistant" || Boolean(textFromUiMessage(message)) || messageActionIds(message).length > 0, isAbort, isError, isDisconnect, finished: Boolean(finishReason) });
      if (emptyReplyError) onError(emptyReplyError);
      if (emptyRegeneration) {
        // The SDK already dropped the earlier reply from `messages`; it is still saved, so show it again.
        onReplyKept?.();
        return;
      }
      const resolvedConversationId = message.metadata?.conversationId;
      if (!resolvedConversationId) {
        return;
      }

      const historyMessages = uiMessagesToHistoryMessages(messages);
      const firstUserMessage = historyMessages.find(
        (item) => item.role === "user",
      );
      onConversationResolved({
        conversationId: resolvedConversationId,
        messages: historyMessages,
        title: firstUserMessage?.content.slice(0, 80) || "Copilot session",
      });
    },
  });

  useEffect(() => {
    isActiveRef.current = true;
    return () => {
      isActiveRef.current = false;
      try {
        runtime.thread.cancelRun();
      } catch {
        // No active run to cancel.
      }
    };
  }, [runtime]);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <SreThread
        incidentId={incidentId}
        useLiveConnectorTools={useLiveConnectorTools && canUseLiveConnectors}
        canUseLiveConnectors={canUseLiveConnectors}
        onUseLiveConnectorToolsChange={(enabled) => {
          setUseLiveConnectorTools(enabled);
          onUseLiveConnectorToolsChange?.(enabled);
        }}
        onClearError={onClearError}
      />
    </AssistantRuntimeProvider>
  );
}
