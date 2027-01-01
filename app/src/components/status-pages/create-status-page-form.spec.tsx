import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";

const mockCreateStatusPage = jest.fn();
jest.mock("@/actions/create-status-page", () => ({ createStatusPage: (...a: unknown[]) => mockCreateStatusPage(...a) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1" }));
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));

import { CreateStatusPageForm } from "./create-status-page-form";

const mockCheck = jest.fn();
jest.mock("@/hooks/use-status-page-address", () => ({ useStatusPageAddress: (...a: unknown[]) => mockCheck(...a) }));

describe("the address", () => {
  const open = (domain?: string) => render(<CreateStatusPageForm domain={domain} onSuccess={jest.fn()} onCancel={jest.fn()} />);
  const title = (value: string) => fireEvent.change(screen.getByLabelText(/Title/), { target: { value } });
  const create = () => fireEvent.click(screen.getByRole("button", { name: "Create Status Page" }));
  beforeEach(() => {
    jest.clearAllMocks();
    mockCheck.mockReturnValue({ state: "free", message: "Free to use" });
    mockCreateStatusPage.mockResolvedValue({ success: true, statusPage: { id: "s1" } });
  });

  it("follows the title until someone types one", async () => {
    open("supercheck.io");
    title("Ha");
    expect(screen.getByLabelText("Address")).toHaveValue("");
    title("Harbor Goods");
    expect(screen.getByLabelText("Address")).toHaveValue("harbor-goods");
    expect(screen.getByText("Filled in from the title. Change it if you like.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "Harbor Status" } });
    title("Harbor Goods Ltd");
    expect(screen.getByLabelText("Address")).toHaveValue("harbor-status");
    expect(screen.queryByText(/Filled in from the title/)).toBeNull();
    create();
    await waitFor(() => expect(mockCreateStatusPage).toHaveBeenCalledWith(expect.objectContaining({ name: "Harbor Goods Ltd", address: "harbor-status" }), "p1"));
  });

  it("can be left empty", async () => {
    open("supercheck.io");
    title("Harbor Goods");
    fireEvent.change(screen.getByLabelText("Address"), { target: { value: "" } });
    create();
    await waitFor(() => expect(mockCreateStatusPage).toHaveBeenCalled());
    expect(mockCreateStatusPage.mock.calls[0][0]).not.toHaveProperty("address");
  });

  it("is checked before the page is made", async () => {
    open("supercheck.io");
    title("Login");
    create();
    await waitFor(() => expect(screen.getByLabelText("Address")).toBeInvalid());
    expect(mockCreateStatusPage).not.toHaveBeenCalled();
  });

  it("says at the field when someone else was faster, and takes the suggestion", async () => {
    mockCreateStatusPage.mockResolvedValueOnce({ success: false, code: "address_taken", message: "This address is taken. Choose another one." });
    mockCheck.mockReturnValue({ state: "free", message: "Free to use", suggestion: "harbor-goods-2" });
    open("supercheck.io");
    title("Harbor Goods");
    create();
    expect(await screen.findByText("This address is taken")).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Use harbor-goods-2" }));
    await waitFor(() => expect(screen.queryByText("This address is taken")).toBeNull());
    create();
    await waitFor(() => expect(mockCreateStatusPage).toHaveBeenLastCalledWith(expect.objectContaining({ address: "harbor-goods-2" }), "p1"));
  });

  it.each([undefined, "localhost"])("is not offered without a public status page domain (%s)", async (domain) => {
    open(domain);
    title("Harbor Goods");
    expect(screen.queryByLabelText("Address")).toBeNull();
    create();
    await waitFor(() => expect(mockCreateStatusPage).toHaveBeenCalled());
    expect(mockCreateStatusPage.mock.calls[0][0]).not.toHaveProperty("address");
  });
});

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
