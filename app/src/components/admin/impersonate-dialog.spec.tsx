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
  expect(await screen.findByText(/no organization memberships/i)).toBeInTheDocument();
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
  expect(await screen.findByText(/no organization memberships/i)).toBeInTheDocument();
  errorLog.mockRestore();
});
