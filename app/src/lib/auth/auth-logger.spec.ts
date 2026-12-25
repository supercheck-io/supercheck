import { createLogger } from "@better-auth/core/env";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { inspect } from "node:util";
import { authLogger } from "./auth-logger";

const failedQuery = () => new DrizzleQueryError("select 1 from session where token = $1", ["tok_secret"], new Error("connection refused"));

it.each([
  ["as an argument", "INTERNAL_SERVER_ERROR", failedQuery()],
  ["as the cause", "INTERNAL_SERVER_ERROR", new Error("Failed to get session", { cause: failedQuery() })],
  ["as the message", failedQuery() as unknown as string, undefined],
  ["as the text of an argument", "Introspection error:", failedQuery().message],
])("keeps the session token of a failed query out of the log: %s", (_name, message, arg) => {
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  createLogger(authLogger).error(message, arg);
  const line = log.mock.calls.flat().map((part) => inspect(part)).join(" ");
  log.mockRestore();
  expect(line).toContain("[Better Auth]");
  expect(line).not.toContain("tok_secret");
});
