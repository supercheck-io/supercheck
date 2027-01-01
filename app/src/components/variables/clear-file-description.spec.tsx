import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import type { Variable } from "./schema";
import { VariableDialog } from "./variable-dialog";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
global.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as never;

const file = {
  id: "v1", key: "TEST_DATA", isSecret: "false", type: "file", fileName: "data.csv", fileSize: 10, description: "Old customers",
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
} as unknown as Variable;

/** Saves the description and returns what the request carries; the server keeps the old text when the field is missing. */
async function save(description: string) {
  jest.clearAllMocks();
  const fetchMock = jest.fn(async (_url: string, _init: RequestInit) => ({ ok: true, json: async () => ({ success: true, data: file }) }));
  global.fetch = fetchMock as unknown as typeof fetch;
  render(<VariableDialog open onOpenChange={jest.fn()} projectId="p1" variable={file} onSuccess={jest.fn()} />);
  fireEvent.change(await screen.findByDisplayValue("Old customers"), { target: { value: description } });
  fireEvent.click(screen.getByRole("button", { name: /update|save/i }));
  await waitFor(() => expect(toast.success).toHaveBeenCalled());
  return (fetchMock.mock.calls.find(([, init]) => init.method === "PUT")![1].body as FormData).get("description");
}

it("control: sends a changed description", async () => {
  expect(await save("New customers")).toBe("New customers");
});

it("sends a cleared description, so that it is really removed", async () => {
  expect(await save("")).toBe("");
});
