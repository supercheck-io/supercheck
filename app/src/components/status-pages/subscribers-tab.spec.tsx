import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { deleteSubscriber, resendVerificationEmail, resendWebhookVerification, rotateSubscriberWebhookSecret } from "@/actions/get-status-page-subscribers";
import { SubscribersTab, getSubscriberStatus } from "./subscribers-tab";

jest.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => null,
  DropdownMenuItem: ({ children, onSelect }: { children: React.ReactNode; onSelect?: () => void }) => (
    <button role="menuitem" onClick={onSelect}>{children}</button>
  ),
}));

const toastError = jest.fn();
jest.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => toastError(...a), success: jest.fn() } }));

const getSubscribers = jest.fn();
jest.mock("@/actions/get-status-page-subscribers", () => ({
  getStatusPageSubscribers: (...a: unknown[]) => getSubscribers(...a),
  deleteSubscriber: jest.fn(),
  resendVerificationEmail: jest.fn(),
  resendWebhookVerification: jest.fn(),
  rotateSubscriberWebhookSecret: jest.fn(),
}));

const subscriber = {
  id: "s1",
  mode: "webhook",
  endpoint: "https://example.test/hook",
  email: null,
  verifiedAt: null,
  createdAt: new Date("2024-01-01"),
};

beforeEach(() => {
  toastError.mockClear();
  getSubscribers.mockResolvedValue({
    success: true,
    subscribers: [subscriber],
    stats: { total: 1, verified: 0, pending: 1 },
  });
});

it("shows delete, resend and rotate actions to users who can update", async () => {
  render(<SubscribersTab statusPageId="p1" canUpdate />);
  expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
  expect(screen.queryByRole("menuitem", { name: "Rotate signing secret" })).not.toBeInTheDocument(); // pending: nothing to rotate yet
  expect(screen.getByRole("menuitem", { name: "Resend challenge" })).toBeInTheDocument();
});
it("offers rotation only for a verified, not quarantined endpoint", async () => {
  getSubscribers.mockResolvedValue({
    success: true,
    subscribers: [{ ...subscriber, verifiedAt: new Date("2024-01-02"), quarantinedAt: null }],
    stats: { total: 1, verified: 1, pending: 0 },
  });
  const { unmount } = render(<SubscribersTab statusPageId="p1" canUpdate />);
  expect(await screen.findByRole("menuitem", { name: "Rotate signing secret" })).toBeInTheDocument();
  unmount();
  getSubscribers.mockResolvedValue({
    success: true,
    subscribers: [{ ...subscriber, verifiedAt: new Date("2024-01-02"), quarantinedAt: new Date("2024-02-01") }],
    stats: { total: 1, verified: 1, pending: 0 },
  });
  render(<SubscribersTab statusPageId="p1" canUpdate />);
  await screen.findByRole("menuitem", { name: "Delete" });
  expect(screen.queryByRole("menuitem", { name: "Rotate signing secret" })).not.toBeInTheDocument();
});

it("shows the replacement signing secret once after a resent challenge verifies", async () => {
  const { resendWebhookVerification } = jest.requireMock("@/actions/get-status-page-subscribers") as { resendWebhookVerification: jest.Mock };
  resendWebhookVerification.mockResolvedValue({ success: true, webhookSecret: "new-secret", message: "Webhook endpoint verified" });
  render(<SubscribersTab statusPageId="p1" canUpdate />);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Resend challenge" }));
  expect(await screen.findByLabelText("New webhook signing secret")).toHaveValue("new-secret");
});

it("keeps every replacement secret when two resends finish back to back", async () => {
  const { resendWebhookVerification } = jest.requireMock("@/actions/get-status-page-subscribers") as { resendWebhookVerification: jest.Mock };
  getSubscribers.mockResolvedValue({
    success: true,
    subscribers: [subscriber, { ...subscriber, id: "s2", endpoint: "https://example.test/hook2" }],
    stats: { total: 2, verified: 0, pending: 2 },
  });
  resendWebhookVerification
    .mockResolvedValueOnce({ success: true, webhookSecret: "first", message: "Webhook endpoint verified" })
    .mockResolvedValueOnce({ success: true, webhookSecret: "second", message: "Webhook endpoint verified" });
  render(<SubscribersTab statusPageId="p1" canUpdate />);
  const [a, b] = await screen.findAllByRole("menuitem", { name: "Resend challenge" });
  fireEvent.click(a);
  fireEvent.click(b);
  expect(await screen.findByLabelText("New webhook signing secret")).toHaveValue("first");
  expect(screen.getByRole("alertdialog")).toHaveTextContent("For https://example.test/hook.");
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(await screen.findByLabelText("New webhook signing secret")).toHaveValue("second");
  expect(screen.getByRole("alertdialog")).toHaveTextContent("For https://example.test/hook2.");
});

it("hides mutating actions from viewers", async () => {
  render(<SubscribersTab statusPageId="p1" canUpdate={false} />);
  await screen.findByText("https://example.test/hook");
  expect(screen.queryByRole("button", { name: /^Actions for/ })).toBeNull();
});

it("keeps the clamped page after deleting the last row of the last page", async () => {
  const { deleteSubscriber } = jest.requireMock("@/actions/get-status-page-subscribers") as { deleteSubscriber: jest.Mock };
  const many = (n: number) => ({
    success: true,
    subscribers: Array.from({ length: n }, (_, i) => ({ ...subscriber, id: `s${i}`, endpoint: `https://example.test/${i}` })),
    stats: { total: n, verified: 0, pending: n },
  });
  deleteSubscriber.mockResolvedValue({ success: true });
  // jsdom has no layout, so the page size stays at its default of 10.
  getSubscribers.mockResolvedValueOnce(many(11)).mockResolvedValueOnce(many(10)).mockResolvedValueOnce(many(25));
  render(<SubscribersTab statusPageId="p1" canUpdate />);
  fireEvent.click(await screen.findByRole("button", { name: "Go to next page" }));
  expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();

  const deleteLast = async () => {
    fireEvent.click(screen.getAllByRole("menuitem", { name: "Delete" })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  };
  await deleteLast();
  expect(await screen.findByText("Page 1 of 1")).toBeInTheDocument();
  // More rows later must not bring back the old page 2.
  await deleteLast();
  expect(await screen.findByText("Page 1 of 3")).toBeInTheDocument();
});

it("derives one status: quarantined, then verified, then pending", () => {
  const d = new Date();
  expect(getSubscriberStatus({ verifiedAt: d, quarantinedAt: d })).toBe("quarantined");
  expect(getSubscriberStatus({ verifiedAt: d, quarantinedAt: null })).toBe("verified");
  expect(getSubscriberStatus({ verifiedAt: null, quarantinedAt: null })).toBe("pending");
});

it("shows an error with Retry when the load fails, and recovers on retry", async () => {
  getSubscribers.mockResolvedValueOnce({ success: false, message: "Access denied", subscribers: [], stats: { total: 0, verified: 0, pending: 0, quarantined: 0 } });
  render(<SubscribersTab statusPageId="p1" canUpdate />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Access denied");
  expect(toastError).not.toHaveBeenCalled(); // the error panel already says it
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("https://example.test/hook")).toBeInTheDocument();
});

it("shows a rejected load as an error with Retry", async () => {
  getSubscribers.mockRejectedValueOnce(new Error("Failed to find Server Action"));
  render(<SubscribersTab statusPageId="p1" canUpdate />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Please try again.");
  expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
});

it("toasts when a refresh fails while rows are shown", async () => {
  const { deleteSubscriber } = jest.requireMock("@/actions/get-status-page-subscribers") as { deleteSubscriber: jest.Mock };
  deleteSubscriber.mockResolvedValue({ success: true });
  getSubscribers
    .mockResolvedValueOnce({ success: true, subscribers: [subscriber], stats: { total: 1, verified: 0, pending: 1 } })
    .mockResolvedValueOnce({ success: false, message: "Access denied" });
  render(<SubscribersTab statusPageId="p1" canUpdate />);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  await waitFor(() => expect(toastError).toHaveBeenCalledWith("Failed to load subscribers", { description: "Access denied" }));
});

it("labels quarantined rows as Quarantined in the table and CSV export", async () => {
  const d = new Date("2024-01-01");
  getSubscribers.mockResolvedValue({
    success: true,
    subscribers: [{ ...subscriber, verifiedAt: d, quarantinedAt: d }],
    stats: { total: 1, verified: 0, pending: 0, quarantined: 1 },
  });
  const parts: unknown[] = [];
  const RealBlob = global.Blob;
  global.Blob = class extends RealBlob { constructor(p?: BlobPart[], o?: BlobPropertyBag) { super(p, o); parts.push(...(p ?? [])); } } as typeof Blob;
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = jest.fn(() => "blob:x");
  URL.revokeObjectURL = jest.fn();
  try {
    render(<SubscribersTab statusPageId="p1" canUpdate />);
    await screen.findByText("https://example.test/hook");
    expect(screen.getAllByText("Quarantined").length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole("button", { name: /Export CSV/ })[0]);
    expect(parts.join("")).toContain(",Quarantined,");
  } finally {
    global.Blob = RealBlob;
    Object.assign(URL, { createObjectURL, revokeObjectURL });
  }
});

it("escapes addresses and URLs in the CSV export", async () => {
  getSubscribers.mockResolvedValue({
    success: true,
    subscribers: [
      { ...subscriber, id: "s1", endpoint: "https://example.test/hook?ids=1,2" },
      { ...subscriber, id: "s2", mode: "email", endpoint: null, email: "+1+2@example.test" },
    ],
    stats: { total: 2, verified: 2, pending: 0, quarantined: 0 },
  });
  const parts: unknown[] = [];
  const RealBlob = global.Blob;
  global.Blob = class extends RealBlob { constructor(p?: BlobPart[], o?: BlobPropertyBag) { super(p, o); parts.push(...(p ?? [])); } } as typeof Blob;
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = jest.fn(() => "blob:x");
  URL.revokeObjectURL = jest.fn();
  try {
    render(<SubscribersTab statusPageId="p1" canUpdate />);
    await screen.findByText("+1+2@example.test");
    fireEvent.click(screen.getAllByRole("button", { name: /Export CSV/ })[0]);
    expect(parts.join("")).toContain('"https://example.test/hook?ids=1,2",webhook,');
    expect(parts.join("")).toContain("'+1+2@example.test,email,");
  } finally {
    global.Blob = RealBlob;
    Object.assign(URL, { createObjectURL, revokeObjectURL });
  }
});

describe("a row action that cannot reach the server", () => {
  const rows = (row: object) => getSubscribers.mockResolvedValue({ success: true, subscribers: [{ ...subscriber, ...row }], stats: { total: 1, verified: 0, pending: 1 } });
  const text = "Could not reach the server. Try again, or reload the page.";
  beforeEach(() => {
    for (const action of [deleteSubscriber, resendVerificationEmail, resendWebhookVerification, rotateSubscriberWebhookSecret]) {
      (action as jest.Mock).mockReset().mockRejectedValue(new Error("offline"));
    }
  });

  it.each([
    ["Resend challenge", {}],
    ["Resend verification", { mode: "email", endpoint: null, email: "a@example.test" }],
  ])("says so after %s and lets the user try again", async (name, row) => {
    rows(row);
    render(<SubscribersTab statusPageId="p1" canUpdate />);
    fireEvent.click(await screen.findByRole("menuitem", { name }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.any(String), { description: text }));
    fireEvent.click(screen.getByRole("menuitem", { name }));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(2));
  });

  it("says so after Delete", async () => {
    render(<SubscribersTab statusPageId="p1" canUpdate />);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Failed to remove subscriber", { description: text }));
  });

  it("says so after rotating a secret", async () => {
    rows({ verifiedAt: new Date("2024-01-02"), quarantinedAt: null });
    render(<SubscribersTab statusPageId="p1" canUpdate />);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rotate signing secret" }));
    fireEvent.click(await screen.findByRole("button", { name: /rotate/i }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(text));
  });
});

it("lets the search field and the header shrink to a phone's width, while loading and after", async () => {
  render(<SubscribersTab statusPageId="p1" canUpdate />);
  const check = () => {
    const search = screen.getByPlaceholderText("Search by email or webhook URL...");
    expect(search).toHaveClass("w-full", "sm:w-[300px]");
    expect(search).not.toHaveClass("w-[300px]");
    expect(screen.getByRole("button", { name: "Export CSV" }).parentElement).toHaveClass("flex-wrap", "w-full");
  };
  check();
  await screen.findByRole("menuitem", { name: "Delete" });
  check();
  expect(screen.getByText("Rows per page").parentElement!.parentElement).toHaveClass("flex-wrap");
});
