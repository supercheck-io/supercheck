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
