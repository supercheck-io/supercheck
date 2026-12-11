import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { AICreateButton } from "./ai-create-button";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));

const respond = (status: number, body: unknown) => {
  global.fetch = jest.fn().mockResolvedValue({ ok: false, status, statusText: "", json: async () => body }) as jest.Mock;
};

async function generate() {
  render(
    <AICreateButton currentScript="" testType="browser" isVisible initialIsOpen initialPrompt="Open the home page and check the title" onAICreateSuccess={jest.fn()} />,
  );
  fireEvent.click(await screen.findByRole("button", { name: /generate/i }));
  await waitFor(() => expect(toast.error).toHaveBeenCalled());
  return (toast.error as jest.Mock).mock.calls[0][1].description as string;
}

beforeEach(() => jest.clearAllMocks());

describe("AICreateButton error toasts", () => {
  it("shows the server's 402 explanation", async () => {
    respond(402, { message: "Contact support to restore billing." });
    expect(await generate()).toBe("Contact support to restore billing.");
  });

  it("shows a 403 explanation sent as error, such as a same-origin rejection", async () => {
    respond(403, { error: "Request origin does not match this app." });
    expect(await generate()).toBe("Request origin does not match this app.");
  });

  it("falls back to the permission message when a 403 has no explanation", async () => {
    respond(403, {});
    expect(await generate()).toBe("You do not have permission to create tests.");
  });
});
