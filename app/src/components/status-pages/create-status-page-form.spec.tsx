import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";

const mockCreateStatusPage = jest.fn();
jest.mock("@/actions/create-status-page", () => ({ createStatusPage: (...a: unknown[]) => mockCreateStatusPage(...a) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1" }));
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));

import { CreateStatusPageForm } from "./create-status-page-form";

describe("CreateStatusPageForm expected project", () => {
  beforeEach(() => jest.clearAllMocks());

  const submit = () => {
    render(<CreateStatusPageForm onSuccess={jest.fn()} onCancel={jest.fn()} />);
    fireEvent.change(screen.getByLabelText(/Title/), { target: { value: "Status" } });
    fireEvent.submit(screen.getByLabelText(/Title/).closest("form")!);
  };

  it("sends the project the form opened in to the action", async () => {
    mockCreateStatusPage.mockResolvedValue({ success: true, statusPage: { id: "s1" } });
    submit();
    await waitFor(() => expect(mockCreateStatusPage).toHaveBeenCalledWith(expect.objectContaining({ name: "Status" }), "p1"));
  });

  it("creates one page on a double click", async () => {
    const onSuccess = jest.fn();
    mockCreateStatusPage.mockResolvedValue({ success: true, statusPage: { id: "s1" } });
    render(<CreateStatusPageForm onSuccess={onSuccess} onCancel={jest.fn()} />);
    fireEvent.change(screen.getByLabelText(/Title/), { target: { value: "Status" } });
    const create = screen.getByRole("button", { name: "Create Status Page" });
    fireEvent.click(create);
    fireEvent.click(create);
    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    expect(mockCreateStatusPage).toHaveBeenCalledTimes(1);
  });

  it("shows the server's message when another tab switched the project", async () => {
    mockCreateStatusPage.mockResolvedValue({ success: false, message: "Project changed in another tab" });
    submit();
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Failed to create status page", { description: "Project changed in another tab" }),
    );
  });
});
