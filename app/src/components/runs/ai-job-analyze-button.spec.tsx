import { fireEvent, render, screen } from "@testing-library/react";

import { AIJobAnalyzeButton } from "./ai-job-analyze-button";

jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }));
jest.mock("@monaco-editor/react", () => ({
  loader: { config: jest.fn() },
  __esModule: true,
  default: ({ value }: { value: string }) => <pre>{value}</pre>,
  useMonaco: () => null,
}));
jest.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }));

it("shows a stream error inside the report dialog, not only a toast", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'data: {"type":"error","error":"AI generation failed. Try again."}\n\n',
        ),
      );
      controller.close();
    },
  });
  global.fetch = jest.fn().mockResolvedValue({ ok: true, body: stream }) as never;

  render(<AIJobAnalyzeButton runId="run-1" jobName="Checkout" jobType="playwright" />);
  fireEvent.click(screen.getByRole("button", { name: /ai analyze/i }));

  expect(await screen.findByTestId("report-error")).toHaveTextContent(
    "The analysis failed: AI generation failed. Try again.",
  );
});
