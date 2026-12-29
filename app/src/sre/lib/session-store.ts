import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

import {
  sreChatConversations,
  sreChatMessages,
  sreCopilotActions,
  sreIncidents,
} from "@/db/schema";
import { actionIdsFromAttachments, REPLACED_ACTION_OUTCOME } from "@/lib/sre/chat-action-ids";
import { db } from "@/utils/db";

/** Attachment markers: an interrupted reply stays out of prompts; a superseded one was replaced by a regenerated reply. */
export const SRE_MESSAGE_INTERRUPTED = "interrupted";
export const SRE_MESSAGE_SUPERSEDED = "superseded";
export const isSreMessageSuperseded = (row: { attachments: Record<string, unknown>[] | null }) =>
  Boolean(row.attachments?.some((item) => item.type === SRE_MESSAGE_SUPERSEDED));

const MAX_MESSAGE_CONTENT_LENGTH = 32_000;
const MAX_TITLE_LENGTH = 200;
const MAX_ATTACHMENTS = 10;
const MAX_EVIDENCE_IDS = 100;

const scopeSchema = z.record(z.string(), z.unknown()).optional().nullable();
const attachmentsSchema = z
  .array(z.record(z.string(), z.unknown()))
  .max(MAX_ATTACHMENTS)
  .optional()
  .nullable();
const evidenceIdsSchema = z
  .array(z.string().guid())
  .max(MAX_EVIDENCE_IDS)
  .optional()
  .nullable();

const sessionScopeSchema = z.object({
  organizationId: z.string().guid(),
  projectId: z.string().guid(),
  userId: z.string().guid(),
});

const createConversationSchema = sessionScopeSchema.extend({
  incidentId: z.string().guid().optional().nullable(),
  title: z.string().trim().max(MAX_TITLE_LENGTH).optional().nullable(),
  scope: scopeSchema,
});

const conversationLookupSchema = sessionScopeSchema.extend({
  conversationId: z.string().guid(),
});

const listConversationsSchema = sessionScopeSchema.extend({
  incidentId: z.string().guid().optional().nullable(),
  includeArchived: z.boolean().optional().default(false),
  limit: z.number().int().min(1).max(100).optional().default(50),
});

const appendMessageSchema = conversationLookupSchema.extend({
  id: z.string().guid().optional(),
  role: z.enum(["user", "assistant", "system", "tool"]),
  content: z.string().max(MAX_MESSAGE_CONTENT_LENGTH).optional().nullable(),
  attachments: attachmentsSchema,
  toolCallId: z.string().guid().optional().nullable(),
  evidenceItemIds: evidenceIdsSchema,
  investigationRunId: z.string().guid().optional().nullable(),
  modelId: z.string().trim().max(100).optional().nullable(),
  tokenCount: z.number().int().min(0).max(1_000_000).optional().nullable(),
});

export type SreSessionScope = z.infer<typeof sessionScopeSchema>;
export type CreateSreConversationInput = z.infer<
  typeof createConversationSchema
>;
export type ListSreConversationsInput = z.input<typeof listConversationsSchema>;
export type AppendSreMessageInput = z.infer<typeof appendMessageSchema>;

export class SreSessionStoreError extends Error {
  constructor(
    message: string,
    readonly code: "invalid_input" | "not_found" | "incident_not_found" | "already_superseded",
  ) {
    super(message);
    this.name = "SreSessionStoreError";
  }
}

function parseOrThrow<T>(schema: z.ZodSchema<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new SreSessionStoreError(
      "Invalid SRE session store input",
      "invalid_input",
    );
  }

  return parsed.data;
}

function normalizeTitle(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, MAX_TITLE_LENGTH) : null;
}

export async function createSreConversation(input: CreateSreConversationInput) {
  const parsed = parseOrThrow(createConversationSchema, input);

  if (parsed.incidentId) {
    const incident = await db.query.sreIncidents.findFirst({
      where: and(
        eq(sreIncidents.id, parsed.incidentId),
        eq(sreIncidents.organizationId, parsed.organizationId),
        eq(sreIncidents.projectId, parsed.projectId),
      ),
      columns: { id: true },
    });

    if (!incident) {
      throw new SreSessionStoreError(
        "Incident not found or access denied",
        "incident_not_found",
      );
    }
  }

  const now = new Date();
  const [conversation] = await db
    .insert(sreChatConversations)
    .values({
      organizationId: parsed.organizationId,
      projectId: parsed.projectId,
      userId: parsed.userId,
      incidentId: parsed.incidentId ?? null,
      title: normalizeTitle(parsed.title),
      scope: parsed.scope ?? {},
      status: "active",
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  return conversation;
}

export async function getSreConversation(
  input: z.infer<typeof conversationLookupSchema>,
) {
  const parsed = parseOrThrow(conversationLookupSchema, input);

  const conversation = await db.query.sreChatConversations.findFirst({
    where: and(
      eq(sreChatConversations.id, parsed.conversationId),
      eq(sreChatConversations.organizationId, parsed.organizationId),
      eq(sreChatConversations.projectId, parsed.projectId),
      eq(sreChatConversations.userId, parsed.userId),
    ),
  });

  if (!conversation) {
    throw new SreSessionStoreError(
      "Conversation not found or access denied",
      "not_found",
    );
  }

  return conversation;
}

export async function listSreConversations(input: ListSreConversationsInput) {
  const parsed = parseOrThrow(listConversationsSchema, input);

  return db
    .select()
    .from(sreChatConversations)
    .where(
      and(
        eq(sreChatConversations.organizationId, parsed.organizationId),
        eq(sreChatConversations.projectId, parsed.projectId),
        eq(sreChatConversations.userId, parsed.userId),
        parsed.incidentId
          ? eq(sreChatConversations.incidentId, parsed.incidentId)
          : undefined,
        parsed.includeArchived
          ? undefined
          : eq(sreChatConversations.status, "active"),
      ),
    )
    .orderBy(desc(sreChatConversations.updatedAt))
    .limit(parsed.limit ?? 50);
}

/**
 * With `limit`, returns the newest `limit` messages, still oldest first. Replies replaced by a regeneration are left
 * out before the limit (a replacement shares its original's `createdAt`), and `id` breaks timestamp ties.
 */
export async function listSreMessages(
  input: z.infer<typeof conversationLookupSchema> & { limit?: number },
) {
  const { limit, ...lookup } = input;
  const conversation = await getSreConversation(lookup);
  const base = db
    .select()
    .from(sreChatMessages)
    .where(
      and(
        eq(sreChatMessages.conversationId, conversation.id),
        sql`not (coalesce(${sreChatMessages.attachments}, '[]'::jsonb) @> ${JSON.stringify([{ type: SRE_MESSAGE_SUPERSEDED }])}::jsonb)`,
      ),
    );
  if (!limit) return base.orderBy(asc(sreChatMessages.createdAt), asc(sreChatMessages.id));
  const newest = await base.orderBy(desc(sreChatMessages.createdAt), desc(sreChatMessages.id)).limit(limit);
  return newest.reverse();
}

/** Messages of one conversation by id; ids outside the conversation are simply not returned. */
export async function listSreMessagesByIds(
  input: z.infer<typeof conversationLookupSchema> & { messageIds: string[] },
) {
  const { messageIds, ...lookup } = input;
  const conversation = await getSreConversation(lookup);
  if (messageIds.length === 0) return [];
  return db
    .select()
    .from(sreChatMessages)
    .where(
      and(
        eq(sreChatMessages.conversationId, conversation.id),
        inArray(sreChatMessages.id, messageIds),
      ),
    );
}

/**
 * `supersedeMessageId` flags the replaced reply in the same transaction as the new one, and cancels its waiting proposals:
 * another tab's empty regeneration may have given them back, and their cards disappear with the reply.
 * `askedAt` is the question's `createdAt`: the reply is filed right after it, so two questions sent at once from two tabs
 * each keep their own answer, whichever finishes first.
 */
export async function appendSreMessage(input: AppendSreMessageInput, options: { supersedeMessageId?: string; askedAt?: Date } = {}) {
  const parsed = parseOrThrow(appendMessageSchema, input);

  return db.transaction(async (tx) => {
    const conversation = await tx.query.sreChatConversations.findFirst({
      where: and(
        eq(sreChatConversations.id, parsed.conversationId),
        eq(sreChatConversations.organizationId, parsed.organizationId),
        eq(sreChatConversations.projectId, parsed.projectId),
        eq(sreChatConversations.userId, parsed.userId),
        eq(sreChatConversations.status, "active"),
      ),
      columns: { id: true },
    });

    if (!conversation) {
      throw new SreSessionStoreError(
        "Active conversation not found or access denied",
        "not_found",
      );
    }

    const now = new Date();
    // A regenerated reply takes the replaced reply's place in the transcript, so a reload keeps it after its question.
    const replaced = options.supersedeMessageId
      ? await flagSuperseded(tx, conversation.id, options.supersedeMessageId)
      : null;
    const replacedActionIds = actionIdsFromAttachments(replaced?.attachments);
    if (replacedActionIds.length) {
      await tx
        .update(sreCopilotActions)
        .set({ status: "cancelled", decidedAt: now, result: { outcome: REPLACED_ACTION_OUTCOME } })
        .where(
          and(
            inArray(sreCopilotActions.id, replacedActionIds),
            eq(sreCopilotActions.conversationId, conversation.id),
            eq(sreCopilotActions.status, "pending"),
          ),
        );
    }
    // Before the insert: this locks the conversation, so the next question sees the time of one saved at the same moment.
    await tx
      .update(sreChatConversations)
      .set({ updatedAt: now })
      .where(eq(sreChatConversations.id, conversation.id));
    const [message] = await tx
      .insert(sreChatMessages)
      .values({
        id: parsed.id,
        conversationId: conversation.id,
        role: parsed.role,
        content: parsed.content ?? null,
        attachments: parsed.attachments ?? [],
        toolCallId: parsed.toolCallId ?? null,
        evidenceItemIds: parsed.evidenceItemIds ?? [],
        investigationRunId: parsed.investigationRunId ?? null,
        modelId: parsed.modelId ?? null,
        tokenCount: parsed.tokenCount ?? null,
        createdAt:
          replaced?.createdAt ??
          (options.askedAt
            ? new Date(options.askedAt.getTime() + 1)
            : parsed.role === "user"
              ? // Leaves 1 ms after the previous question for its reply.
                sql`greatest(${sql.param(now, sreChatMessages.createdAt)}::timestamptz, (select max(${sreChatMessages.createdAt}) + interval '2 milliseconds' from ${sreChatMessages} where ${sreChatMessages.conversationId} = ${conversation.id} and ${sreChatMessages.role} = ${"user"}))`
              : now),
      })
      .returning();

    return message;
  });
}

/** Flags a reply replaced by a regeneration so later prompts and reloaded history skip it. */
export async function markSreMessageSuperseded(
  input: z.infer<typeof conversationLookupSchema> & { messageId: string },
) {
  const { messageId, ...lookup } = input;
  const conversation = await getSreConversation(lookup);
  await flagSuperseded(db, conversation.id, messageId);
}

/**
 * Claims the reply for one regeneration: only a reply not yet superseded is flagged. When two tabs regenerate the
 * same reply, the second claim finds no row and throws, rolling back that tab's appended reply (no duplicate).
 */
async function flagSuperseded(executor: Pick<typeof db, "update">, conversationId: string, messageId: string) {
  const supersededMarker = JSON.stringify([{ type: SRE_MESSAGE_SUPERSEDED }]);
  const [claimed] = await executor
    .update(sreChatMessages)
    .set({
      attachments: sql`coalesce(${sreChatMessages.attachments}, '[]'::jsonb) || ${supersededMarker}::jsonb`,
    })
    .where(
      and(
        eq(sreChatMessages.id, messageId),
        eq(sreChatMessages.conversationId, conversationId),
        sql`not (coalesce(${sreChatMessages.attachments}, '[]'::jsonb) @> ${supersededMarker}::jsonb)`,
      ),
    )
    .returning({ id: sreChatMessages.id, createdAt: sreChatMessages.createdAt, attachments: sreChatMessages.attachments });
  if (!claimed) {
    throw new SreSessionStoreError("The reply was already replaced or is not in this conversation", "already_superseded");
  }
  return claimed;
}

export async function archiveSreConversation(
  input: z.infer<typeof conversationLookupSchema>,
) {
  const parsed = parseOrThrow(conversationLookupSchema, input);
  const [conversation] = await db
    .update(sreChatConversations)
    .set({ status: "archived", updatedAt: new Date() })
    .where(
      and(
        eq(sreChatConversations.id, parsed.conversationId),
        eq(sreChatConversations.organizationId, parsed.organizationId),
        eq(sreChatConversations.projectId, parsed.projectId),
        eq(sreChatConversations.userId, parsed.userId),
        or(
          eq(sreChatConversations.status, "active"),
          eq(sreChatConversations.status, "archived"),
        ),
      ),
    )
    .returning();

  if (!conversation) {
    throw new SreSessionStoreError(
      "Conversation not found or access denied",
      "not_found",
    );
  }

  return conversation;
}
