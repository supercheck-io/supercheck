/** @jest-environment node */
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/project-context", () => ({
  requireProjectContext: jest.fn(),
}));
jest.mock("@/lib/rbac/middleware", () => ({
  checkPermissionWithContext: jest.fn(),
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/sre/lib/session-store", () => ({
  SRE_MESSAGE_INTERRUPTED: "interrupted",
  SRE_MESSAGE_SUPERSEDED: "superseded",
  archiveSreConversation: jest.fn(),
}));
jest.mock("@/utils/db", () => ({
  db: {
    select: jest.fn(),
    query: { sreChatConversations: { findFirst: jest.fn() } },
  },
}));

import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { requireProjectContext } from "@/lib/project-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { archiveSreConversation } from "@/sre/lib/session-store";
import {
  archiveSreCopilotChat,
  getSreCopilotChatHistories,
  getSreCopilotChatMessages,
  searchSreCopilotChats,
} from "./sre-ai";

const { db } = jest.requireMock("@/utils/db");
const context = {
  userId: "user-1",
  organizationId: "org-1",
  project: { id: "project-1" },
};
const conversationId = "018f0000-0000-7000-8000-000000000001";

beforeEach(() => {
  jest.resetAllMocks();
  jest
    .mocked(requireProjectContext)
    .mockResolvedValue(
      context as Awaited<ReturnType<typeof requireProjectContext>>,
    );
  jest.mocked(checkPermissionWithContext).mockReturnValue(true);
});

it("includes incident chats in private project history", async () => {
  const where = jest.fn((_query: SQL) => ({
    orderBy: () => ({
      limit: async () => [
        {
          id: conversationId,
          incidentId: "incident-1",
          title: "Incident question",
          updatedAt: new Date("2026-10-09"),
        },
      ],
    }),
  }));
  const subquery = { as: () => ({ rank: "rank", createdAt: "createdAt" }) };
  db.select
    .mockReturnValueOnce({ from: () => ({ where }) })
    .mockReturnValueOnce({ from: () => ({ where: () => subquery }) })
    .mockReturnValueOnce({
      from: () => ({ where: () => ({ orderBy: async () => [] }) }),
    });
  const result = await getSreCopilotChatHistories();
  expect(result).toMatchObject({
    success: true,
    histories: [{ conversationId, incidentId: "incident-1" }],
  });
  const query = new PgDialect().sqlToQuery(where.mock.calls[0][0]);
  expect(query.params).toEqual(
    expect.arrayContaining([
      context.userId,
      context.organizationId,
      context.project.id,
      "active",
    ]),
  );
  expect(query.sql).not.toContain('"incident_id" is null');
});

it("returns an empty history without a message query when there are no chats", async () => {
  db.select.mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) });
  expect(await getSreCopilotChatHistories()).toEqual({ success: true, histories: [] });
  expect(db.select).toHaveBeenCalledTimes(1);
});

it("adds the incident's newest chat when it fell outside the 30-chat limit", async () => {
  const incidentId = "018f0000-0000-7000-8000-0000000000aa";
  const recent = { id: conversationId, incidentId: null, title: "Recent", updatedAt: new Date("2026-10-09") };
  const older = { id: "018f0000-0000-7000-8000-000000000002", incidentId, title: "Incident", updatedAt: new Date("2026-09-01") };
  const incidentWhere = jest.fn((_query: SQL) => ({ orderBy: () => ({ limit: async () => [older] }) }));
  db.select
    .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [recent] }) }) }) })
    .mockReturnValueOnce({ from: () => ({ where: incidentWhere }) })
    .mockReturnValueOnce({ from: () => ({ where: () => ({ as: () => ({ rank: "rank", createdAt: "createdAt" }) }) }) })
    .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) });
  const result = await getSreCopilotChatHistories(incidentId);
  expect(result).toMatchObject({ success: true, histories: [{ conversationId }, { conversationId: older.id, incidentId }] });
  const query = new PgDialect().sqlToQuery(incidentWhere.mock.calls[0][0]);
  expect(query.params).toEqual(expect.arrayContaining([incidentId, context.userId, context.project.id]));
});

it("does not look the incident up again when its chat is already in the list", async () => {
  const incidentId = "018f0000-0000-7000-8000-0000000000aa";
  db.select.mockReturnValueOnce({
    from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [{ id: conversationId, incidentId, title: "x", updatedAt: new Date() }] }) }) }),
  });
  db.select.mockReturnValueOnce({ from: () => ({ where: () => ({ as: () => ({ rank: "rank", createdAt: "createdAt" }) }) }) });
  db.select.mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) });
  await getSreCopilotChatHistories(incidentId);
  expect(db.select).toHaveBeenCalledTimes(3);
});

it("loads all chats' messages in one bounded query instead of one per chat", async () => {
  const conversations = [conversationId, "018f0000-0000-7000-8000-000000000002"].map((id, i) => ({
    id, incidentId: null, title: `Chat ${i}`, updatedAt: new Date("2026-10-09"),
  }));
  const messageWhere = jest.fn((_query: SQL) => ({ as: () => ({ rank: "rank", createdAt: "createdAt" }) }));
  const row = (id: string, conversation: string, role: string, content: string, attachments: unknown = null) => ({
    id, conversationId: conversation, role, content, modelId: null, attachments, createdAt: new Date(),
  });
  db.select
    .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => conversations }) }) }) })
    .mockReturnValueOnce({ from: () => ({ where: messageWhere }) })
    .mockReturnValueOnce({
      from: () => ({
        where: () => ({
          orderBy: async () => [
            row("m1", conversations[0].id, "user", "hi"),
            row("m2", conversations[1].id, "user", "yo"),
            row("m3", conversations[0].id, "assistant", "cut", [
              { type: "interrupted" },
              { type: "citations", items: [{ id: `connector_${"a".repeat(12)}`, title: "Pod", rawContentExcerpt: '{"name":"DB_PASSWORD","value":"hunter2"}' }] },
            ]),
          ],
        }),
      }),
    });
  const result = await getSreCopilotChatHistories();
  expect(db.select).toHaveBeenCalledTimes(3); // chats + ranked subquery + rows, regardless of chat count
  expect(result).toMatchObject({
    success: true,
    histories: [
      { conversationId: conversations[0].id, messages: [{ id: "m1" }, { id: "m3", interrupted: true }] },
      { conversationId: conversations[1].id, messages: [{ id: "m2" }] },
    ],
  });
  expect(JSON.stringify(result)).toContain("[REDACTED]"); // secrets saved before redaction knew them
  expect(JSON.stringify(result)).not.toContain("hunter2");
  const query = new PgDialect().sqlToQuery(messageWhere.mock.calls[0][0]);
  expect(query.params).toEqual(expect.arrayContaining(conversations.map((c) => c.id)));
  expect(query.sql).toContain("@>"); // superseded replies are filtered out
});

it("allows an owner to archive an incident chat with the same tenant and user checks", async () => {
  db.query.sreChatConversations.findFirst.mockResolvedValue({
    id: conversationId,
  });
  expect(await archiveSreCopilotChat({ conversationId })).toEqual({
    success: true,
  });
  const query = new PgDialect().sqlToQuery(
    db.query.sreChatConversations.findFirst.mock.calls[0][0].where,
  );
  expect(query.params).toEqual(
    expect.arrayContaining([
      context.userId,
      context.organizationId,
      context.project.id,
      conversationId,
    ]),
  );
  expect(archiveSreConversation).toHaveBeenCalledWith(
    expect.objectContaining({ userId: context.userId, conversationId }),
  );
});

it("rejects chat history for a viewer before reading messages", async () => {
  jest.mocked(checkPermissionWithContext).mockReturnValue(false);
  expect(await getSreCopilotChatHistories()).toMatchObject({
    success: false,
    histories: [],
  });
  expect(db.select).not.toHaveBeenCalled();
});

it("refuses to archive while the organization is pending deletion", async () => {
  jest.mocked(requireProjectContext).mockResolvedValue({ ...context, orgPendingDeletion: true } as Awaited<ReturnType<typeof requireProjectContext>>);
  db.query.sreChatConversations.findFirst.mockResolvedValue({ id: conversationId });
  expect(await archiveSreCopilotChat({ conversationId })).toMatchObject({ success: false });
  expect(archiveSreConversation).not.toHaveBeenCalled();
});

it("does not archive an inaccessible conversation", async () => {
  db.query.sreChatConversations.findFirst.mockResolvedValue(null);
  expect(await archiveSreCopilotChat({ conversationId })).toMatchObject({
    success: false,
  });
  expect(archiveSreConversation).not.toHaveBeenCalled();
});

describe("history paging", () => {
  const conversation = { id: conversationId, incidentId: null, title: "Chat", updatedAt: new Date("2026-10-09") };
  const messageRow = (n: number, extra: Record<string, unknown> = {}) => ({
    id: `m${String(n).padStart(3, "0")}`, conversationId, role: "user", content: `message ${n}`, modelId: null, attachments: null, createdAt: new Date(n), ...extra,
  });
  const historyWithRows = async (count: number) => {
    db.select
      .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [conversation] }) }) }) })
      .mockReturnValueOnce({ from: () => ({ where: () => ({ as: () => ({ rank: "rank", createdAt: "createdAt", id: "id" }) }) }) })
      .mockReturnValueOnce({
        from: () => ({ where: () => ({ orderBy: async () => Array.from({ length: count }, (_, i) => messageRow(i + 1)) }) }),
      });
    return getSreCopilotChatHistories();
  };

  it("sends the newest 20 messages per chat and flags older ones", async () => {
    const result = await historyWithRows(21); // the query asks for 21: one extra proves there is more
    expect(result).toMatchObject({ success: true, histories: [{ hasEarlier: true }] });
    const [history] = (result as { histories: Array<{ messages: Array<{ id: string }> }> }).histories;
    expect(history.messages).toHaveLength(20);
    expect(history.messages[0].id).toBe("m002"); // the extra, oldest row is dropped
    expect(history.messages[19].id).toBe("m021");
  });

  it("does not flag older messages when the chat fits in one page", async () => {
    const result = await historyWithRows(20);
    expect(result).toMatchObject({ success: true, histories: [{ hasEarlier: false }] });
    expect((result as { histories: Array<{ messages: unknown[] }> }).histories[0].messages).toHaveLength(20);
  });

  describe("getSreCopilotChatMessages", () => {
    const input = { conversationId, before: "018f0000-0000-7000-8000-0000000000bb" };
    const lookup = (found: boolean, whereSpy = jest.fn()) =>
      db.select.mockReturnValueOnce({
        from: () => ({ where: (query: SQL) => { whereSpy(query); return { limit: async () => (found ? [{ id: conversationId }] : []) }; } }),
      });
    const page = (rows: unknown[], whereSpy = jest.fn()) =>
      db.select.mockReturnValueOnce({
        from: () => ({ where: (query: SQL) => { whereSpy(query); return { orderBy: () => ({ limit: async () => rows }) }; } }),
      });

    it("returns one page oldest first and says whether more remain", async () => {
      const lookupWhere = jest.fn();
      const pageWhere = jest.fn();
      lookup(true, lookupWhere);
      // 51 rows newest first: a full page of 50 plus the probe row.
      page(Array.from({ length: 51 }, (_, i) => messageRow(100 - i)), pageWhere);
      const result = await getSreCopilotChatMessages(input);
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.hasEarlier).toBe(true);
      expect(result.messages).toHaveLength(50);
      expect(result.messages[0].id).toBe("m051");
      expect(result.messages[49].id).toBe("m100");
      expect(result.cursor).toBe("m051"); // oldest row of the page

      const scope = new PgDialect().sqlToQuery(lookupWhere.mock.calls[0][0]);
      expect(scope.params).toEqual(expect.arrayContaining([context.userId, context.organizationId, context.project.id, conversationId]));
      const query = new PgDialect().sqlToQuery(pageWhere.mock.calls[0][0]);
      expect(query.params).toEqual(expect.arrayContaining([conversationId, input.before]));
      expect(query.sql).toContain("<"); // keyset cursor on (created_at, id)
      expect(query.sql).toContain("@>"); // superseded replies stay hidden
    });

    it("reports no earlier messages on the last page and skips unusable rows", async () => {
      lookup(true);
      page([messageRow(3), messageRow(2, { content: "" }), messageRow(1, { role: "tool" })]);
      expect(await getSreCopilotChatMessages(input)).toMatchObject({
        success: true,
        hasEarlier: false,
        cursor: "m001",
        messages: [{ id: "m003" }],
      });
    });

    it("does not read messages of a chat the caller does not own", async () => {
      lookup(false);
      expect(await getSreCopilotChatMessages(input)).toMatchObject({ success: false, messages: [] });
      expect(db.select).toHaveBeenCalledTimes(1);
    });

    it("rejects a viewer without access and malformed ids before touching the database", async () => {
      jest.mocked(checkPermissionWithContext).mockReturnValue(false);
      expect(await getSreCopilotChatMessages(input)).toMatchObject({ success: false, messages: [] });
      jest.mocked(checkPermissionWithContext).mockReturnValue(true);
      expect(await getSreCopilotChatMessages({ conversationId: "nope", before: input.before })).toMatchObject({ success: false });
      expect(await getSreCopilotChatMessages({ conversationId, before: "nope" })).toMatchObject({ success: false });
      expect(db.select).not.toHaveBeenCalled();
    });

    it("returns a safe error when the query fails", async () => {
      const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
      db.select.mockImplementationOnce(() => { throw new Error("db down: secret detail"); });
      const result = await getSreCopilotChatMessages(input);
      expect(result).toEqual({ success: false, error: "Failed to load earlier messages", messages: [] });
      spy.mockRestore();
    });
  });

  describe("searchSreCopilotChats", () => {
    const searchChain = (conversations: unknown[], whereSpy = jest.fn()) => {
      db.select
        .mockReturnValueOnce({
          from: () => ({ where: (query: SQL) => { whereSpy(query); return { orderBy: () => ({ limit: async () => conversations }) }; } }),
        })
        .mockReturnValueOnce({ from: () => ({ where: () => sql`select 1` }) }); // the message EXISTS subquery
    };

    it("searches titles and message text within the caller's chats and returns them as history", async () => {
      const whereSpy = jest.fn();
      searchChain([conversation], whereSpy);
      db.select
        .mockReturnValueOnce({ from: () => ({ where: () => ({ as: () => ({ rank: "rank", createdAt: "createdAt", id: "id" }) }) }) })
        .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: async () => [messageRow(1)] }) }) });
      const result = await searchSreCopilotChats({ query: "  pool  " });
      expect(result).toMatchObject({ success: true, histories: [{ conversationId, hasEarlier: false, messages: [{ id: "m001" }] }] });
      const query = new PgDialect().sqlToQuery(whereSpy.mock.calls[0][0]);
      expect(query.params).toEqual(expect.arrayContaining([context.userId, context.organizationId, context.project.id, "active", "%pool%"]));
      expect(query.sql).toContain("ilike");
      expect(query.sql).toContain("exists");
    });

    it("matches LIKE wildcards in the query literally", async () => {
      const whereSpy = jest.fn();
      searchChain([], whereSpy);
      await searchSreCopilotChats({ query: "100%_\\done" });
      const query = new PgDialect().sqlToQuery(whereSpy.mock.calls[0][0]);
      expect(query.params).toContain("%100\\%\\_\\\\done%");
    });

    it("rejects an empty or oversized query and a viewer without access", async () => {
      expect(await searchSreCopilotChats({ query: "   " })).toMatchObject({ success: false, histories: [] });
      expect(await searchSreCopilotChats({ query: "x" })).toMatchObject({ success: false });
      expect(await searchSreCopilotChats({ query: "x".repeat(101) })).toMatchObject({ success: false });
      jest.mocked(checkPermissionWithContext).mockReturnValue(false);
      expect(await searchSreCopilotChats({ query: "pool" })).toMatchObject({ success: false, histories: [] });
      expect(db.select).not.toHaveBeenCalled();
    });

    it("returns a safe error when the search fails", async () => {
      const spy = jest.spyOn(console, "error").mockImplementation(() => undefined);
      db.select.mockImplementationOnce(() => { throw new Error("boom"); });
      expect(await searchSreCopilotChats({ query: "pool" })).toEqual({ success: false, error: "Failed to search SRE AI chats", histories: [] });
      spy.mockRestore();
    });
  });
});
