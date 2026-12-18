import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { UnsubscribeContent } from "./unsubscribe-content";
import { getSubscriberByToken } from "@/actions/unsubscribe-from-status-page";
import { getTranslations } from "@/lib/status-page-translations";

jest.mock("@/actions/unsubscribe-from-status-page", () => ({
  getSubscriberByToken: jest.fn(),
  unsubscribeFromStatusPage: jest.fn(),
}));

const t = getTranslations("en");
const lookup = getSubscriberByToken as jest.Mock;

it("shows a retryable message, not an invalid link, when the lookup is rate limited", async () => {
  lookup
    .mockResolvedValueOnce({ success: false, subscriber: null, rateLimited: true, retryAfter: 600 })
    .mockResolvedValueOnce({ success: false, subscriber: null });

  render(<UnsubscribeContent token="tok" />);

  expect(await screen.findByText(t.unsubscribeError)).toBeInTheDocument();
  expect(screen.queryByText(t.invalidUnsubscribeLink)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: t.tryAgain }));

  await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
  expect(await screen.findByText(t.invalidUnsubscribeLink)).toBeInTheDocument();
});

it("offers a retry instead of a spinner or an invalid link when the lookup fails on the network", async () => {
  lookup.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  render(<UnsubscribeContent token="tok" />);
  expect(await screen.findByText(t.unsubscribeError)).toBeInTheDocument();
  expect(screen.queryByText(t.invalidUnsubscribeLink)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: t.tryAgain })).toBeInTheDocument();
});

it("does not link a public visitor to the authenticated status pages list on an invalid link", async () => {
  lookup.mockResolvedValueOnce({ success: false, subscriber: null });
  render(<UnsubscribeContent token="tok" />);
  expect(await screen.findByText(t.invalidUnsubscribeLink)).toBeInTheDocument();
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
});

it("sets the page language and direction from the status page, and the visitor's language on an invalid link", async () => {
  lookup.mockResolvedValueOnce({
    success: true,
    subscriber: { id: "s", email: "a@example.com", statusPageId: "p", purgeAt: null, statusPage: { name: "Acme", language: "ar" } },
  });
  const first = render(<UnsubscribeContent token="tok" />);
  expect(await screen.findByText(getTranslations("ar").unsubscribeFromUpdates)).toBeInTheDocument();
  expect(document.documentElement).toHaveAttribute("lang", "ar");
  expect(document.documentElement).toHaveAttribute("dir", "rtl");
  first.unmount();

  const language = jest.spyOn(window.navigator, "language", "get").mockReturnValue("de-DE");
  lookup.mockResolvedValueOnce({ success: false, subscriber: null });
  render(<UnsubscribeContent token="tok" />);
  expect(await screen.findByText(getTranslations("de").invalidUnsubscribeLink)).toBeInTheDocument();
  language.mockRestore();
});
