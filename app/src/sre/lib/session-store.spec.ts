/** @jest-environment node */

jest.mock("@/utils/db", () => ({
  db: {
    query: {
      sreIncidents: { findFirst: jest.fn() },
      sreChatConversations: { findFirst: jest.fn() },
    },
    insert: jest.fn(),
    update: jest.fn(),
    select: jest.fn(),
    transaction: jest.fn(),
  },
}));

import type { SQL } from "drizzle-orm";
import {
  appendSreMessage,
  archiveSreConversation,
  createSreConversation,
  listSreConversations,
  markSreMessageSuperseded,
  SreSessionStoreError,
} from "./session-store";

const { db: mockDb } = jest.requireMock("@/utils/db") as {
  db: {
    query: {
      sreIncidents: { findFirst: jest.Mock };
      sreChatConversations: { findFirst: jest.Mock };
    };
    insert: jest.Mock;
    update: jest.Mock;
    select: jest.Mock;
    transaction: jest.Mock;
  };
};

const scope = {
  organizationId: "018f0000-0000-7000-8000-000000000001",
  projectId: "018f0000-0000-7000-8000-000000000002",
  userId: "018f0000-0000-7000-8000-000000000003",
};

describe("SRE session store", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("flags a reply as superseded only inside the caller's own conversation", async () => {
    const conversationId = "018f0000-0000-7000-8000-000000000004";
    const returning = jest.fn().mockResolvedValue([{ id: "018f0000-0000-7000-8000-000000000005" }]);
    const where = jest.fn((_condition: SQL) => ({ returning }));
    const set = jest.fn(() => ({ where }));
    mockDb.update.mockReturnValue({ set });
    mockDb.query.sreChatConversations.findFirst.mockResolvedValueOnce({ id: conversationId });
    await markSreMessageSuperseded({ ...scope, conversationId, messageId: "018f0000-0000-7000-8000-000000000005" });
    // The conversation is resolved with the tenant and user scope first, then the row is updated by (id, conversation).
    expect(mockDb.query.sreChatConversations.findFirst).toHaveBeenCalled();
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core") as typeof import("drizzle-orm/pg-core");
    const { params } = new PgDialect().sqlToQuery(where.mock.calls[0][0]);
    expect(params).toEqual(expect.arrayContaining(["018f0000-0000-7000-8000-000000000005", conversationId]));
    const setQuery = new PgDialect().sqlToQuery((set.mock.calls[0] as unknown as [{ attachments: never }])[0].attachments);
    expect(JSON.stringify(setQuery.params)).toContain("superseded");
    mockDb.query.sreChatConversations.findFirst.mockResolvedValueOnce(undefined);
    await expect(
      markSreMessageSuperseded({ ...scope, conversationId, messageId: "018f0000-0000-7000-8000-000000000005" }),
    ).rejects.toBeInstanceOf(SreSessionStoreError);
  });

  it("rejects invalid scoped inputs before querying", async () => {
    await expect(
      createSreConversation({ ...scope, organizationId: "bad" }),
    ).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it("validates incident ownership before creating incident-scoped conversations", async () => {
    mockDb.query.sreIncidents.findFirst.mockResolvedValue(null);

    await expect(
      createSreConversation({
        ...scope,
        incidentId: "018f0000-0000-7000-8000-000000000004",
        title: "Investigate checkout",
      }),
    ).rejects.toBeInstanceOf(SreSessionStoreError);

    expect(mockDb.query.sreIncidents.findFirst).toHaveBeenCalledTimes(1);
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it("creates scoped conversations with normalized titles", async () => {
    mockDb.query.sreIncidents.findFirst.mockResolvedValue({ id: "incident" });
    const returning = jest.fn().mockResolvedValue([{ id: "conversation" }]);
    const values = jest.fn(() => ({ returning }));
    mockDb.insert.mockReturnValue({ values });

    const result = await createSreConversation({
      ...scope,
      title: "  Checkout incident  ",
    });

    expect(result).toEqual({ id: "conversation" });
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Checkout incident", status: "active" }),
    );
  });

  it("appends messages only to active scoped conversations", async () => {
    const message = { id: "message" };
    const values = jest.fn(() => ({
      returning: jest.fn().mockResolvedValue([message]),
    }));
    const tx = {
      query: {
        sreChatConversations: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ id: "018f0000-0000-7000-8000-000000000005" }),
        },
      },
      insert: jest.fn(() => ({
        values,
      })),
      update: jest.fn(() => ({
        set: jest.fn(() => ({ where: jest.fn().mockResolvedValue([]) })),
      })),
    };
    mockDb.transaction.mockImplementation(
      async (callback: (transaction: typeof tx) => Promise<unknown>) =>
        callback(tx),
    );

    await expect(
      appendSreMessage({
        ...scope,
        conversationId: "018f0000-0000-7000-8000-000000000005",
        id: "018f0000-0000-4000-8000-000000000006",
        role: "user",
        content: "What happened?",
      }),
    ).resolves.toBe(message);

    expect(tx.query.sreChatConversations.findFirst).toHaveBeenCalledTimes(1);
    expect(tx.insert).toHaveBeenCalledTimes(1);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ id: "018f0000-0000-4000-8000-000000000006" }),
    );
    expect(tx.update).toHaveBeenCalledTimes(1);

    // The conversation row is locked first, so a question sent at the same moment is seen and leaves room for its reply.
    expect(tx.update.mock.invocationCallOrder[0]).toBeLessThan(tx.insert.mock.invocationCallOrder[0]!);
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core") as typeof import("drizzle-orm/pg-core");
    const [row] = values.mock.calls[0] as unknown as [{ createdAt: SQL }];
    const { sql, params } = new PgDialect().sqlToQuery(row.createdAt);
    expect(sql).toMatch(/^greatest\(\$1::timestamptz, .*max\("sre_chat_messages"."created_at"\) \+ interval '2 milliseconds'/);
    expect(params).toEqual([expect.stringMatching(/^\d{4}-.*Z$/), "018f0000-0000-7000-8000-000000000005", "user"]);
  });

  it("uses scoped select chains for conversation listing and archival", async () => {
    const limit = jest.fn().mockResolvedValue([]);
    const orderBy = jest.fn(() => ({ limit }));
    const where = jest.fn(() => ({ orderBy }));
    const from = jest.fn(() => ({ where }));
    mockDb.select.mockReturnValue({ from });

    await listSreConversations(scope);
    expect(where).toHaveBeenCalledTimes(1);

    const archiveReturning = jest
      .fn()
      .mockResolvedValue([{ id: "conversation", status: "archived" }]);
    const archiveWhere = jest.fn(() => ({ returning: archiveReturning }));
    const archiveSet = jest.fn(() => ({ where: archiveWhere }));
    mockDb.update.mockReturnValue({ set: archiveSet });

    await expect(
      archiveSreConversation({
        ...scope,
        conversationId: "018f0000-0000-7000-8000-000000000005",
      }),
    ).resolves.toMatchObject({ status: "archived" });
    expect(archiveSet).toHaveBeenCalledWith(
      expect.objectContaining({ status: "archived" }),
    );
  });
});
