import { render, screen, waitFor } from "@testing-library/react";
import { ImpersonateDialog } from "./impersonate-dialog";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const fetchMock = jest.fn();

function renderDialog(userId: string, userName: string) {
  return render(
    <ImpersonateDialog
      open
      onOpenChange={jest.fn()}
      userId={userId}
      userName={userName}
      userEmail={`${userId}@example.test`}
    />,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = fetchMock as unknown as typeof fetch;
});

it("does not keep the previous user's organizations when the next fetch fails", async () => {
  fetchMock.mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      organizations: [{ organizationId: "o1", organizationName: "Previous Org", role: "org_owner" }],
    }),
  });
  const { rerender } = renderDialog("u1", "Ada");
  expect(await screen.findByText("Previous Org")).toBeInTheDocument();

  fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({}) });
  rerender(
    <ImpersonateDialog
      open
      onOpenChange={jest.fn()}
      userId="u2"
      userName="Bo"
      userEmail="bo@example.test"
    />,
  );

  await waitFor(() => expect(screen.queryByText("Previous Org")).toBeNull());
  expect(await screen.findByText(/could not load this user/i)).toBeInTheDocument();
  expect(screen.queryByText(/no organization memberships/i)).toBeNull();
  expect(screen.getByRole("button", { name: /impersonate/i })).toBeDisabled();
});

it("clears organizations when the fetch throws", async () => {
  fetchMock.mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      organizations: [{ organizationId: "o1", organizationName: "Previous Org", role: "org_owner" }],
    }),
  });
  const { rerender } = renderDialog("u1", "Ada");
  expect(await screen.findByText("Previous Org")).toBeInTheDocument();

  const errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
  fetchMock.mockRejectedValueOnce(new Error("network"));
  rerender(
    <ImpersonateDialog
      open
      onOpenChange={jest.fn()}
      userId="u2"
      userName="Bo"
      userEmail="bo@example.test"
    />,
  );

  await waitFor(() => expect(screen.queryByText("Previous Org")).toBeNull());
  expect(await screen.findByText(/could not load this user/i)).toBeInTheDocument();
  expect(screen.queryByText(/no organization memberships/i)).toBeNull();
  expect(screen.getByRole("button", { name: /impersonate/i })).toBeDisabled();
  errorLog.mockRestore();
});

it("ignores a late response for the previous user", async () => {
  let resolveFirst: (value: unknown) => void = () => {};
  fetchMock.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }));
  const { rerender } = renderDialog("u1", "Ada");

  fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ organizations: [] }) });
  rerender(
    <ImpersonateDialog
      open
      onOpenChange={jest.fn()}
      userId="u2"
      userName="Bo"
      userEmail="bo@example.test"
    />,
  );
  expect(await screen.findByText(/no organization memberships/i)).toBeInTheDocument();

  resolveFirst({
    ok: true,
    json: async () => ({
      organizations: [{ organizationId: "o1", organizationName: "Ada's Org", role: "org_owner" }],
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(screen.queryByText("Ada's Org")).toBeNull();
});
