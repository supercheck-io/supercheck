import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const rotate = jest.fn().mockResolvedValue({ success: true, message: "Saved" });
jest.mock("@/lib/server-actions/sre-connectors", () => ({ rotateSreConnectorCredential: (input: unknown) => rotate(input) }));
jest.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: { value: string; onValueChange: (value: string) => void; children: React.ReactNode }) => (
    <select aria-label="type" value={value} onChange={(event) => onValueChange(event.target.value)}>{children}</select>
  ),
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => <option value={value}>{children}</option>,
  SelectTrigger: () => null,
  SelectValue: () => null,
}));

import { ConnectorCredentialDialog } from "./connector-credential-dialog";

it.each([
  ["api_key", { secret: "new-key" }],
  // Bearer means the standard Authorization header, so an earlier custom header is cleared.
  ["bearer_token", { secret: "new-key", headerName: "" }],
])("sends an MCP %s", async (type, value) => {
  render(<ConnectorCredentialDialog connector={{ id: "c1", name: "Docs", type: "mcp" } as never} open onOpenChange={jest.fn()} onSaved={jest.fn()} />);
  fireEvent.change(screen.getByLabelText("type"), { target: { value: type } });
  const field = document.querySelector<HTMLElement>("#rotate-credential-value, textarea, input[type=password]")!;
  fireEvent.change(field, { target: { value: "new-key" } });
  fireEvent.submit(field.closest("form")!);
  await waitFor(() => expect(rotate).toHaveBeenLastCalledWith({ id: "c1", credentialType: type, value }));
});
