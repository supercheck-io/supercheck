/** @jest-environment node */
// Nothing listens on this port, so every query of the real database module fails.
process.env.DATABASE_URL = "postgres://u:p@127.0.0.1:1/x";

jest.mock("@/utils/db", () => jest.requireActual("@/utils/db"));
jest.mock("@/utils/auth", () => ({ auth: { api: {} } }));
const mockContext = jest.fn();
jest.mock("@/lib/project-context", () => ({ requireProjectContext: () => mockContext() }));

import { postgresClient } from "@/utils/db";
import { getStatusPageById, getStatusPages } from "./get-status-pages";

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  mockContext.mockResolvedValue({ project: { id: "p" }, organizationId: "o" });
});
afterAll(() => postgresClient.end({ timeout: 0 }));

describe("a server action that answers with the text of what it caught", () => {
  it.each([["a list", getStatusPages], ["one row", () => getStatusPageById("s")]])("gives a plain sentence when the query for %s fails", async (_name, action) => {
    const result = await action();
    expect(result).toMatchObject({ success: false, message: expect.stringMatching(/: Something went wrong\. Try again\.$/) });
    expect(JSON.stringify(result)).not.toMatch(/select|status_pages|organization_id/i);
  });

  it("still gives a message that was written for the user", async () => {
    mockContext.mockRejectedValue(new Error("Access denied"));
    expect(await getStatusPages()).toMatchObject({ message: "Failed to fetch status pages: Access denied" });
  });
});
