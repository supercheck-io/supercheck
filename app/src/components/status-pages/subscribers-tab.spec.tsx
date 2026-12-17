import { fireEvent, render, screen } from "@testing-library/react";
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
  getSubscribers.mockResolvedValue({
    success: true,
    subscribers: [subscriber],
    stats: { total: 1, verified: 0, pending: 1 },
  });
});

it("shows delete, resend and rotate actions to users who can update", async () => {
  render(<SubscribersTab statusPageId="p1" canUpdate />);
  expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
  expect(screen.getByRole("menuitem", { name: "Rotate signing secret" })).toBeInTheDocument();
  expect(screen.getByRole("menuitem", { name: "Resend challenge" })).toBeInTheDocument();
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
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("https://example.test/hook")).toBeInTheDocument();
});
