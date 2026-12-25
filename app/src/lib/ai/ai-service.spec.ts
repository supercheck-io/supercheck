/** @jest-environment node */
jest.mock("ai", () => ({ generateText: jest.fn() }));
jest.mock("./ai-provider", () => ({ getActualModelName: () => "test-model", getProviderGenerationOptions: () => ({}), getProviderModel: () => ({}), validateAIConfiguration: jest.fn() }));
jest.mock("./ai-rate-limiter", () => ({ aiRateLimiter: {} }));
import { generateText } from "ai";
import { AIFixService } from "./ai-service";

it("keeps the customer's prompt out of the error when the provider's answer cannot be read", async () => {
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.mocked(generateText).mockRejectedValue(new Error("JSON parsing failed: Text: my-private-script"));
  const error = await AIFixService.generateScriptFix({ prompt: "my-private-script" }).catch((e: Error) => e);
  expect((error as Error).message).toBe("AI_FIX_ERROR: JSON parsing failed: [redacted]");
});

it("does not log an answer it cannot use", async () => {
  const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
  jest.mocked(generateText).mockResolvedValue({ text: "my-private-script without a code block", usage: {} } as never);
  await expect(AIFixService.generateScriptFix({ prompt: "fix it" })).rejects.toThrow("Failed to parse AI response");
  const lines = JSON.stringify(log.mock.calls);
  log.mockRestore();
  expect(lines).toContain("AI response parsing failed");
  expect(lines).not.toContain("my-private-script");
});
