import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemberColumns, type OrgMember } from "./member-columns";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() } }));

const member = {
  type: "member", id: "u2", name: "Sam", email: "sam@x.io", role: "project_editor", image: null, joinedAt: new Date().toISOString(), projects: [],
} as unknown as OrgMember;
const projects = [
  { id: "0190a000-0000-7000-8000-000000000001", name: "Shop" },
  { id: "0190a000-0000-7000-8000-000000000002", name: "Payments" },
];
const json = (body: unknown, ok = true, status = 200) => ({ ok, status, headers: { get: () => "application/json" }, json: async () => body });

/** Opens Edit access for Sam, who is in Shop, ticks Payments too, and saves. Returns the projects the PUT sends. */
async function addPayments(memberProjects: () => unknown) {
  const puts: string[][] = [];
  const read = jest.fn(memberProjects);
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/projects/members/")) return read();
    if (init?.method === "PUT") {
      puts.push(JSON.parse(String(init.body)).projectAssignments.map((a: { projectId: string }) => a.projectId));
      return json({ success: true, data: {} });
    }
    return json({ success: true, data: projects.map((p) => ({ ...p, status: "active" })), offCall: [] });
  }) as unknown as typeof fetch;
  const column = createMemberColumns(jest.fn(), projects as never, "u1", "org_admin").find((c) => c.id === "actions")!;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {(column.cell as (ctx: unknown) => React.ReactElement)({ row: { original: member } })}
    </QueryClientProvider>,
  );
  const trigger = screen.getByLabelText("Open actions for Sam");
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: /Edit access/ }));
  await waitFor(() => expect(read).toHaveBeenCalled());
  // A fix may keep the dialog closed: then nothing can be saved, which is fine too.
  const payments = await screen.findByRole("checkbox", { name: /Payments/ }).catch(() => null);
  if (payments) {
    await new Promise((resolve) => setTimeout(resolve, 20)); // the dialog fills its form in a timeout
    fireEvent.click(screen.getByRole("checkbox", { name: /Payments/ }));
    const save = screen.getByRole("button", { name: /Update access/i });
    await waitFor(() => expect(save).toBeEnabled()).catch(() => undefined);
    fireEvent.click(save);
    await waitFor(() => expect(puts).toHaveLength(1)).catch(() => undefined);
  }
  return puts;
}

it("control: adding a project keeps the one the member already has", async () => {
  const puts = await addPayments(() => json({ success: true, projects: [{ projectId: "0190a000-0000-7000-8000-000000000001" }] }));
  expect(puts).toEqual([["0190a000-0000-7000-8000-000000000001", "0190a000-0000-7000-8000-000000000002"]]);
});

it("never saves an access list without the member's projects because they could not be read", async () => {
  const puts = await addPayments(() => json({ error: "Internal server error" }, false, 500));
  // The server deletes every assignment that is not in the list.
  expect(puts.filter((ids) => !ids.includes("0190a000-0000-7000-8000-000000000001"))).toEqual([]);
});
