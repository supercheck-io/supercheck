import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { AIFixButton } from "./ai-fix-button";
import { readAiStream } from "./read-ai-stream";
import { AI_TOO_LONG_MESSAGE } from "@/lib/ai/too-long-message";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock("./read-ai-stream", () => ({ readAiStream: jest.fn() }));

beforeEach(() => jest.clearAllMocks());

it.each([
  ["a cut answer gives its reason and closes the viewer, without 'service unavailable' guidance", AI_TOO_LONG_MESSAGE, 0, 1],
  ["any other failure still shows the guidance", "AI generation failed. Please try again.", 1, 0],
])("%s", async (_name, message, guidanceShown, viewerClosed) => {
  global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200 }) as jest.Mock;
  jest.mocked(readAiStream).mockRejectedValue(new Error(message));
  const onShowGuidance = jest.fn();
  const onAIFixSuccess = jest.fn();
  const onAnswerCut = jest.fn();
  render(<AIFixButton testId="t" failedScript="await page.goto('/')" testType="browser" isVisible onAIFixSuccess={onAIFixSuccess} onShowGuidance={onShowGuidance} onAnswerCut={onAnswerCut} />);
  fireEvent.click(screen.getByRole("button"));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ description: message })));
  await waitFor(() => expect(screen.getByRole("button")).toBeEnabled());
  expect(onShowGuidance).toHaveBeenCalledTimes(guidanceShown);
  expect(onAnswerCut).toHaveBeenCalledTimes(viewerClosed);
  expect(onAIFixSuccess).not.toHaveBeenCalled();
});
