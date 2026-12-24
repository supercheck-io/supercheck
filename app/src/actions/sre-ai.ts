"use server";

import { toolActivityFromAttachments, type SreToolActivity } from "@/lib/sre/chat-activity";
import { actionIdsFromAttachments } from "@/lib/sre/chat-action-ids";
import { permissionDeniedResult } from "@/lib/deletion/org-state";
import { and, asc, desc, eq, exists, ilike, inArray, lte, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { sreChatConversations, sreChatMessages } from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { requireProjectContext } from "@/lib/project-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { citationsFromAttachments, type SreChatCitation } from "@/lib/sre/chat-citations";
import { redactStoredEvidence } from "@/lib/sre/connectors/output-sanitizer";
import { archiveSreConversation, SRE_MESSAGE_INTERRUPTED, SRE_MESSAGE_SUPERSEDED } from "@/sre/lib/session-store";
import { db } from "@/utils/db";

// Newest messages sent per chat in the history list; older ones come from getSreCopilotChatMessages.
const MESSAGES_PER_CHAT = 20;
// Messages per "load earlier" page.
const MESSAGES_PER_PAGE = 50;
const SEARCH_RESULT_LIMIT = 30;

const chatMessagesSchema = z.object({
  conversationId: z.string().guid(),
  // Id of the oldest message the client already has.
  before: z.string().guid(),
});
const searchChatsSchema = z.object({ query: z.string().trim().min(2).max(100) });

const archiveCopilotChatSchema = z.object({
  conversationId: z.string().guid(),
});

export type SreCopilotChatMessage = SreCopilotChatHistory["messages"][number];

export type SreCopilotChatHistory = {
  conversationId: string;
  title: string | null;
  incidentId: string | null;
  updatedAt: string;
  /** True when the chat has messages older than `messages`; page them in with getSreCopilotChatMessages. */
  hasEarlier?: boolean;
  messages: Array<{
    id: string;
    role: "user" | "assistant";
    content: string;
    modelId: string | null;
    interrupted?: boolean;
    /** Evidence the reply cites, saved with it so its footnotes open after a reload. */
    citations?: SreChatCitation[];
    /** What the reply looked up (labels, filters, counts; no results). */
    activity?: SreToolActivity[];
    /** Copilot actions this reply proposed; their cards fetch the current status. */
    actions?: string[];
  }>;
};

type MessageRow = {
  id: string;
  role: string;
  content: string | null;
  modelId: string | null;
  attachments: Array<{ type?: string }> | null;
};

function toHistoryMessages(rows: MessageRow[]): SreCopilotChatMessage[] {
  return rows.flatMap((message) => {
    if ((message.role !== "user" && message.role !== "assistant") || !message.content) return [];
    const citations = message.role === "assistant" ? citationsFromAttachments(message.attachments).map(redactStoredEvidence) : [];
    const activity = message.role === "assistant" ? toolActivityFromAttachments(message.attachments) : [];
    const actions = message.role === "assistant" ? actionIdsFromAttachments(message.attachments) : [];
    return [
      {
        id: message.id,
        role: message.role,
        content: message.content,
        modelId: message.modelId,
        interrupted: message.attachments?.some((item) => item.type === SRE_MESSAGE_INTERRUPTED) || undefined,
        ...(citations.length ? { citations } : {}),
        ...(activity.length ? { activity } : {}),
        ...(actions.length ? { actions } : {}),
      },
    ];
  });
}

const notSuperseded = sql`not (coalesce(${sreChatMessages.attachments}, '[]'::jsonb) @> ${JSON.stringify([{ type: SRE_MESSAGE_SUPERSEDED }])}::jsonb)`;

/** Chats the caller may read, or null: Copilot chat is open to every project role and these are the caller's own chats. */
async function readableChatScope() {
  const { userId, organizationId, project } = await requireProjectContext();
  const canUseCopilot = checkPermissionWithContext("sre_investigation", "view", {
    userId,
    organizationId,
    // Reading saved chats stays available while the organization is pending deletion.
    orgPendingDeletion: false,
    project,
  });
  if (!canUseCopilot) return null;
  return {
    where: and(
      eq(sreChatConversations.organizationId, organizationId),
      eq(sreChatConversations.projectId, project.id),
      eq(sreChatConversations.userId, userId),
      eq(sreChatConversations.status, "active"),
    ),
  };
}

type ConversationRow = typeof sreChatConversations.$inferSelect;

// One query for every conversation's newest messages (not one query per chat); superseded replies are skipped.
// It asks for one more than MESSAGES_PER_CHAT so hasEarlier is known without a count query.
async function loadHistories(conversations: ConversationRow[]): Promise<SreCopilotChatHistory[]> {
  const rows = conversations.length
    ? await (() => {
        const ranked = db
          .select({
            id: sreChatMessages.id,
            conversationId: sreChatMessages.conversationId,
            role: sreChatMessages.role,
            content: sreChatMessages.content,
            modelId: sreChatMessages.modelId,
            attachments: sreChatMessages.attachments,
            createdAt: sreChatMessages.createdAt,
            rank: sql<number>`row_number() over (partition by ${sreChatMessages.conversationId} order by ${sreChatMessages.createdAt} desc, ${sreChatMessages.id} desc)`.as("rank"),
          })
          .from(sreChatMessages)
          .where(
            and(
              inArray(sreChatMessages.conversationId, conversations.map((conversation) => conversation.id)),
              notSuperseded,
            ),
          )
          .as("ranked");
        return db.select().from(ranked).where(lte(ranked.rank, MESSAGES_PER_CHAT + 1)).orderBy(asc(ranked.createdAt), asc(ranked.id));
      })()
    : [];
  const rowsByConversation = new Map<string, typeof rows>();
  for (const row of rows) {
    rowsByConversation.set(row.conversationId, [...(rowsByConversation.get(row.conversationId) ?? []), row]);
  }

  return conversations.map((conversation) => {
    const chatRows = rowsByConversation.get(conversation.id) ?? [];
    const hasEarlier = chatRows.length > MESSAGES_PER_CHAT;
    return {
      conversationId: conversation.id,
      title: conversation.title,
      incidentId: conversation.incidentId,
      updatedAt: conversation.updatedAt.toISOString(),
      hasEarlier,
      messages: toHistoryMessages(hasEarlier ? chatRows.slice(1) : chatRows),
    };
  });
}

/**
 * The newest 30 chats of the project, plus the newest chat of `incidentId` when it fell outside that
 * limit, so an incident's thread is never lost behind newer chats.
 */
export async function getSreCopilotChatHistories(incidentId?: string | null): Promise<
  | { success: true; histories: SreCopilotChatHistory[] }
  | { success: false; error: string; histories: [] }
> {
  try {
    const parsedIncidentId = z.string().guid().safeParse(incidentId);
    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    // Copilot chat is open to every project role (read-only); these are the caller's own chats.
    const canUseCopilot = checkPermissionWithContext(
      "sre_investigation",
      "view",
      {
        userId,
        organizationId,
        // Reading saved chats stays available while the organization is pending deletion; archiving (below) refuses it.
        orgPendingDeletion: false,
        project,
      },
    );

    if (!canUseCopilot) {
      return {
        success: false,
        error: "Insufficient permissions to view SRE AI chats",
        histories: [],
      };
    }

    const scopeWhere = and(
      eq(sreChatConversations.organizationId, organizationId),
      eq(sreChatConversations.projectId, project.id),
      eq(sreChatConversations.userId, userId),
      eq(sreChatConversations.status, "active"),
    );
    const conversations = await db
      .select()
      .from(sreChatConversations)
      .where(scopeWhere)
      .orderBy(desc(sreChatConversations.updatedAt))
      .limit(30);
    if (parsedIncidentId.success && !conversations.some((conversation) => conversation.incidentId === parsedIncidentId.data)) {
      const [incidentChat] = await db
        .select()
        .from(sreChatConversations)
        .where(and(scopeWhere, eq(sreChatConversations.incidentId, parsedIncidentId.data)))
        .orderBy(desc(sreChatConversations.updatedAt))
        .limit(1);
      if (incidentChat) conversations.push(incidentChat);
    }

    return { success: true, histories: await loadHistories(conversations) };
  } catch (error) {
    console.error("Error fetching Copilot chats:", error);
    return {
      success: false,
      error: "Failed to load SRE AI chat history",
      histories: [],
    };
  }
}

/** One page of messages older than `before` in one of the caller's chats, oldest first. */
export async function getSreCopilotChatMessages(input: z.input<typeof chatMessagesSchema>): Promise<
  | { success: true; messages: SreCopilotChatMessage[]; hasEarlier: boolean; cursor: string | null }
  | { success: false; error: string; messages: [] }
> {
  const parsed = chatMessagesSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: "Invalid SRE AI chat messages request", messages: [] };
  }

  try {
    const scope = await readableChatScope();
    if (!scope) {
      return { success: false, error: "Insufficient permissions to view SRE AI chats", messages: [] };
    }

    const { conversationId, before } = parsed.data;
    // Scoped like the list: a conversation id from the client is a selector, not proof of ownership.
    const [conversation] = await db
      .select({ id: sreChatConversations.id })
      .from(sreChatConversations)
      .where(and(scope.where, eq(sreChatConversations.id, conversationId)))
      .limit(1);
    if (!conversation) {
      return { success: false, error: "SRE AI chat not found", messages: [] };
    }

    // The cursor is compared inside the database, so same-millisecond messages keep their order.
    const rows = await db
      .select({
        id: sreChatMessages.id,
        role: sreChatMessages.role,
        content: sreChatMessages.content,
        modelId: sreChatMessages.modelId,
        attachments: sreChatMessages.attachments,
      })
      .from(sreChatMessages)
      .where(
        and(
          eq(sreChatMessages.conversationId, conversation.id),
          notSuperseded,
          sql`(${sreChatMessages.createdAt}, ${sreChatMessages.id}) < (select m.created_at, m.id from sre_chat_messages m where m.id = ${before} and m.conversation_id = ${conversation.id})`,
        ),
      )
      .orderBy(desc(sreChatMessages.createdAt), desc(sreChatMessages.id))
      .limit(MESSAGES_PER_PAGE + 1);

    const hasEarlier = rows.length > MESSAGES_PER_PAGE;
    const pageRows = rows.slice(0, MESSAGES_PER_PAGE);
    return {
      success: true,
      hasEarlier,
      // The oldest row of the page, shown or not, so a page of hidden rows still moves the cursor back.
      cursor: pageRows.at(-1)?.id ?? null,
      messages: toHistoryMessages(pageRows.reverse()),
    };
  } catch (error) {
    console.error("Error fetching Copilot chat messages:", error);
    return { success: false, error: "Failed to load earlier messages", messages: [] };
  }
}

/** The caller's chats whose title or any message contains `query`, newest first, in the history list's shape. */
export async function searchSreCopilotChats(input: z.input<typeof searchChatsSchema>): Promise<
  | { success: true; histories: SreCopilotChatHistory[] }
  | { success: false; error: string; histories: [] }
> {
  const parsed = searchChatsSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: "Invalid SRE AI chat search", histories: [] };
  }

  try {
    const scope = await readableChatScope();
    if (!scope) {
      return { success: false, error: "Insufficient permissions to view SRE AI chats", histories: [] };
    }

    // The query is user text, so LIKE wildcards in it are escaped and matched literally.
    const pattern = `%${parsed.data.query.replace(/[\\%_]/g, "\\$&")}%`;
    const conversations = await db
      .select()
      .from(sreChatConversations)
      .where(
        and(
          scope.where,
          or(
            ilike(sreChatConversations.title, pattern),
            exists(
              db
                .select({ one: sql`1` })
                .from(sreChatMessages)
                .where(
                  and(
                    eq(sreChatMessages.conversationId, sreChatConversations.id),
                    ilike(sreChatMessages.content, pattern),
                    notSuperseded,
                  ),
                ),
            ),
          ),
        ),
      )
      .orderBy(desc(sreChatConversations.updatedAt))
      .limit(SEARCH_RESULT_LIMIT);

    return { success: true, histories: await loadHistories(conversations) };
  } catch (error) {
    console.error("Error searching Copilot chats:", error);
    return { success: false, error: "Failed to search SRE AI chats", histories: [] };
  }
}

export async function archiveSreCopilotChat(
  input: z.input<typeof archiveCopilotChatSchema>,
) {
  const parsed = archiveCopilotChatSchema.safeParse(input);
  if (!parsed.success) {
    return {
      success: false as const,
      error: "Invalid SRE AI chat archive request",
    };
  }

  try {
    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    // Copilot chat is open to every project role (read-only); these are the caller's own chats.
    const canUseCopilot = checkPermissionWithContext(
      "sre_investigation",
      "view",
      {
        userId,
        organizationId,
        orgPendingDeletion,
        project,
      },
    );

    if (!canUseCopilot) {
      return await permissionDeniedResult(organizationId, "Insufficient permissions to archive SRE AI chat");
    }
    // `view` passes the pending-deletion guard; archiving is still a write.
    if (orgPendingDeletion) {
      return await permissionDeniedResult(organizationId, "This organization is scheduled for deletion and is read-only");
    }

    const conversation = await db.query.sreChatConversations.findFirst({
      where: and(
        eq(sreChatConversations.id, parsed.data.conversationId),
        eq(sreChatConversations.organizationId, organizationId),
        eq(sreChatConversations.projectId, project.id),
        eq(sreChatConversations.userId, userId),
      ),
      columns: { id: true },
    });

    if (!conversation) {
      return { success: false as const, error: "SRE AI chat not found" };
    }

    await archiveSreConversation({
      organizationId,
      projectId: project.id,
      userId,
      conversationId: parsed.data.conversationId,
    });

    await logAuditEvent({
      userId,
      organizationId,
      action: "sre_copilot_chat_archived",
      resource: "sre_chat_conversation",
      resourceId: parsed.data.conversationId,
      metadata: { projectId: project.id },
      success: true,
    });

    revalidatePath("/copilot");
    return { success: true as const };
  } catch (error) {
    console.error("Error archiving standalone SRE AI chat:", error);
    return { success: false as const, error: "Failed to archive SRE AI chat" };
  }
}
