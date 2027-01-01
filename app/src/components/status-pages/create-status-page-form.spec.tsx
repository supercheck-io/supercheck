import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";

const mockCreateStatusPage = jest.fn();
jest.mock("@/actions/create-status-page", () => ({ createStatusPage: (...a: unknown[]) => mockCreateStatusPage(...a) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1" }));
jest.mock("@/actions/check-status-page-address", () => ({ checkStatusPageAddress: jest.fn(async () => ({ success: true, free: true })) }));
let mockDomain = "example.test";
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ statusPageDomain: mockDomain, isLoading: false }) }));
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CreateStatusPageForm } from "./create-status-page-form";

const show = (onSuccess = jest.fn()) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CreateStatusPageForm onSuccess={onSuccess} onCancel={jest.fn()} />
    </QueryClientProvider>,
  );

describe("CreateStatusPageForm expected project", () => {
  beforeEach(() => jest.clearAllMocks());

  const submit = () => {
    show();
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
    show(onSuccess);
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

describe("the address", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDomain = "example.test";
  });
  const title = (value: string) => fireEvent.change(screen.getByLabelText(/Title/), { target: { value } });
  const address = (value: string) => fireEvent.change(screen.getByLabelText("Address"), { target: { value } });
  const create = () => fireEvent.click(screen.getByRole("button", { name: "Create Status Page" }));

  it("follows the title until it is typed by hand, also after it was emptied", () => {
    show();
    title("Acme Status");
    expect(screen.getByLabelText("Address")).toHaveValue("acme-status");
    address("acme");
    title("Acme Status Page");
    expect(screen.getByLabelText("Address")).toHaveValue("acme");
    address("");
    title("Acme");
    expect(screen.getByLabelText("Address")).toHaveValue("");
  });

  it("shows a name that was taken meanwhile on the field and keeps the form", async () => {
    mockCreateStatusPage.mockResolvedValue({ success: false, field: "address", message: "This address is taken." });
    show();
    title("Acme");
    create();
    expect(await screen.findByText("This address is taken.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("Address")).toHaveFocus());
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("is not there, and not sent, without a domain for it", async () => {
    mockDomain = "localhost";
    mockCreateStatusPage.mockResolvedValue({ success: true, statusPage: { id: "s1" } });
    show();
    expect(screen.queryByLabelText("Address")).not.toBeInTheDocument();
    title("Acme");
    create();
    await waitFor(() => expect(mockCreateStatusPage).toHaveBeenCalledWith(expect.objectContaining({ name: "Acme", address: "" }), "p1"));
  });
});
