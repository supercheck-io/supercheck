import { fireEvent, render, screen } from "@testing-library/react";
import { CreateStatusPageForm } from "./create-status-page-form";

jest.mock("@/actions/create-status-page", () => ({ createStatusPage: jest.fn() }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ statusPageDomain: "localhost", isLoading: false }) }));
jest.mock("@/actions/check-status-page-address", () => ({ checkStatusPageAddress: jest.fn() }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1" }));

it("links the title error to the title field", async () => {
  render(<CreateStatusPageForm onSuccess={jest.fn()} onCancel={jest.fn()} />);
  const title = screen.getByLabelText(/Title/);
  fireEvent.submit(title.closest("form")!);
  expect(await screen.findByText(/required/i)).toHaveClass("text-destructive");
  expect(title).toHaveAttribute("aria-invalid", "true");
});
