/**
 * @jest-environment-options {"url": "https://app.supercheck.io/tests"}
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { RecordButton } from "./RecordButton";

jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }));

it("hides the instance URL box on app.supercheck.io, which the extension already trusts", async () => {
  Object.defineProperty(window.navigator, "userAgent", {
    value: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0 Safari/537.36",
    configurable: true,
  });
  render(<RecordButton projectId="project-1" />);
  fireEvent.click(screen.getByRole("button", { name: "Record Browser Test" }));
  const dialog = await screen.findByRole("dialog", { name: "Install Supercheck Recorder" });
  expect(within(dialog).getByRole("link", { name: "Install for Chrome" })).toBeInTheDocument();
  expect(within(dialog).queryByText(/Already installed\?/i)).not.toBeInTheDocument();
});
