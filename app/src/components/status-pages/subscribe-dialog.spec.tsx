import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SubscribeDialog } from "./subscribe-dialog";
import { subscribeToStatusPage } from "@/actions/subscribe-to-status-page";
import { getTranslations } from "@/lib/status-page-translations";

import { toast } from "sonner";
import { UnrecognizedActionError } from "next/dist/client/components/unrecognized-action-error";

jest.mock("@/actions/subscribe-to-status-page", () => ({ subscribeToStatusPage: jest.fn() }));
const props = { statusPageId: "00000000-0000-0000-0000-000000000123", statusPageName: "Status", allowEmailSubscribers: true, allowSlackSubscribers: false, allowWebhookSubscribers: false, allowRssFeed: false, allowIncidentSubscribers: false };

it("renders only enabled channels and submits ordinary subscriptions when incident targeting is disabled", async () => {
  jest.mocked(subscribeToStatusPage).mockResolvedValue({ success: true, message: "Check email" });
  render(<SubscribeDialog {...props} />);
  fireEvent.click(screen.getByRole("button"));
  expect(screen.getByRole("tab", { name: /email/i })).toBeInTheDocument();
  expect(screen.queryByRole("tab", { name: /slack/i })).not.toBeInTheDocument();
  expect(screen.queryByRole("tab", { name: /webhook/i })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "test@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: /subscribe/i }));
  await waitFor(() => expect(subscribeToStatusPage).toHaveBeenCalledWith(expect.objectContaining({ subscriptionMode: "email", subscribeToAllIncidents: false })));
});

it("hides the trigger when subscriptions and feeds are disabled", () => {
  render(<SubscribeDialog {...props} allowPageSubscribers={false} />);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("explains that a webhook stays pending until it proves ownership", async () => {
  jest.mocked(toast.success).mockClear();
  jest.mocked(subscribeToStatusPage).mockResolvedValue({
    success: true,
    message: "pending",
    requiresVerification: true,
  });
  render(
    <SubscribeDialog
      {...props}
      allowEmailSubscribers={false}
      allowWebhookSubscribers
    />,
  );
  fireEvent.click(screen.getByRole("button"));
  fireEvent.change(screen.getAllByRole("textbox")[0], {
    target: { value: "https://hooks.example.com/supercheck" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: /subscribe via webhook/i }),
  );
  await waitFor(() =>
    expect(screen.getByText(/verification challenge/i)).toBeInTheDocument(),
  );
  // The challenge failed, so no secret reached the endpoint; the dialog must not claim one did.
  expect(screen.queryByText(/sent to your endpoint/i)).not.toBeInTheDocument();
  expect(screen.queryByText("Copy secret")).not.toBeInTheDocument();
  // Nor that the endpoint is subscribed.
  expect(screen.queryByText(/successful/i)).not.toBeInTheDocument();
  expect(toast.success).not.toHaveBeenCalled();
});

it("says the secret went to the endpoint only after the challenge verified", async () => {
  jest.mocked(subscribeToStatusPage).mockResolvedValue({ success: true, message: "ok", requiresVerification: false });
  render(<SubscribeDialog {...props} allowEmailSubscribers={false} allowWebhookSubscribers />);
  fireEvent.click(screen.getByRole("button"));
  fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: "https://hooks.example.com/supercheck" } });
  fireEvent.click(screen.getByRole("button", { name: /subscribe via webhook/i }));
  expect(await screen.findByText(/sent to your endpoint/i)).toBeInTheDocument();
  expect(screen.queryByText("Copy secret")).not.toBeInTheDocument();
});

it("starts on a feed when page subscriptions are disabled", () => {
  render(<SubscribeDialog {...props} allowPageSubscribers={false} allowRssFeed />);
  fireEvent.click(screen.getByRole("button"));
  expect(screen.queryByRole("tab", { name: /email/i })).not.toBeInTheDocument();
  expect(screen.getByRole("tab", { name: /rss/i })).toHaveAttribute("data-state", "active");
});

it("lets visitors pick components (not incidents) and sends only those", async () => {
  jest.mocked(subscribeToStatusPage).mockResolvedValue({ success: true, message: "Check email" });
  const components = [{ id: "00000000-0000-4000-8000-00000000000a", name: "API" }, { id: "00000000-0000-4000-8000-00000000000b", name: "Dashboard" }];
  render(<SubscribeDialog {...props} allowIncidentSubscribers components={components} />);
  fireEvent.click(screen.getByRole("button"));
  fireEvent.click(screen.getByLabelText(/only specific components/i));
  fireEvent.click(screen.getByLabelText("Dashboard"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "test@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: /subscribe via email/i }));
  await waitFor(() =>
    expect(subscribeToStatusPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscribeToAllComponents: false, selectedComponentIds: [components[1].id], selectedIncidentIds: [] }),
    ),
  );
});

it("offers no component choice with a single component", () => {
  render(<SubscribeDialog {...props} components={[{ id: "c", name: "API" }]} />);
  fireEvent.click(screen.getByRole("button"));
  expect(screen.queryByLabelText(/only specific components/i)).not.toBeInTheDocument();
});

it("follows one incident from its page, without page-wide feeds or a component choice", async () => {
  jest.mocked(subscribeToStatusPage).mockResolvedValue({ success: true, message: "Check email" });
  const incident = { id: "00000000-0000-4000-8000-0000000000aa", name: "Login errors" };
  render(<SubscribeDialog {...props} allowRssFeed allowIncidentSubscribers incident={incident} components={[{ id: "a", name: "A" }, { id: "b", name: "B" }]} />);
  fireEvent.click(screen.getByRole("button"));
  expect(screen.getByText("Login errors")).toBeInTheDocument();
  expect(screen.queryByRole("tab", { name: /rss/i })).not.toBeInTheDocument();
  expect(screen.queryByLabelText(/only specific components/i)).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "test@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: /subscribe via email/i }));
  await waitFor(() =>
    expect(subscribeToStatusPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ subscribeToAllComponents: false, subscribeToAllIncidents: false, selectedComponentIds: [], selectedIncidentIds: [incident.id] }),
    ),
  );
});

it("asks for a refresh when the page is older than the deployed build", async () => {
  jest.mocked(subscribeToStatusPage).mockRejectedValueOnce(new UnrecognizedActionError("Server Action was not found on the server."));
  render(<SubscribeDialog {...props} />);
  fireEvent.click(screen.getByRole("button"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "test@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: /subscribe/i }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("This page is out of date. Refresh the page and try again."));
});

it("keeps the generic message for other request failures", async () => {
  jest.mocked(subscribeToStatusPage).mockRejectedValueOnce(new TypeError("Failed to fetch"));
  render(<SubscribeDialog {...props} />);
  fireEvent.click(screen.getByRole("button"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "test@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: /subscribe/i }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to subscribe"));
});

it("shows an invalid email inline, tied to the field, and does not submit", async () => {
  jest.mocked(subscribeToStatusPage).mockClear();
  render(<SubscribeDialog {...props} />);
  fireEvent.click(screen.getByRole("button"));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "foo@" } });
  fireEvent.click(screen.getByRole("button", { name: /subscribe/i }));
  const error = await screen.findByRole("alert");
  expect(input).toHaveAttribute("aria-invalid", "true");
  expect(input).toHaveAttribute("aria-describedby", error.id);
  expect(subscribeToStatusPage).not.toHaveBeenCalled();
});

const submitEmail = (language: string) => {
  render(<SubscribeDialog {...props} language={language} />);
  fireEvent.click(screen.getByRole("button"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "test@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: getTranslations(language).subscribeViaEmail }));
};

it("promises no email after subscribing by email: it says what to do whether or not the address is already subscribed", async () => {
  jest.useFakeTimers({ doNotFake: ["queueMicrotask"] });
  try {
    jest.mocked(subscribeToStatusPage).mockResolvedValue({ success: true, message: "ok", requiresVerification: true });
    submitEmail("en");
    expect(await screen.findByRole("heading", { name: "Check your inbox" })).toBeInTheDocument();
    const advice = /If it is already subscribed, nothing changed: to receive different updates, use the unsubscribe link/;
    expect(screen.getByText(advice)).toBeInTheDocument();
    expect(screen.queryByText(/successfully subscribed/i)).not.toBeInTheDocument();
    // Two sentences to read, so the dialog waits for the visitor to close it.
    act(() => { jest.advanceTimersByTime(10_000); });
    expect(screen.getByText(advice)).toBeInTheDocument();
  } finally {
    jest.useRealTimers();
  }
});

it.each([
  ["rate_limited", "subscribeTooManyRequests"],
  ["not_available", "subscribeNotAvailable"],
  ["nothing_selected", "selectSubscriptionTarget"],
  ["selection_gone", "subscribeSelectionGone"],
  ["limit_reached", "subscribeLimitReached"],
  ["already_subscribed", "subscribeAlreadySubscribed"],
  // Nothing more exact is translated: the advice for this channel beats an English sentence.
  ["not_delivered", "toastSubscriptionFailedDescription"],
] as const)("shows the refusal %s in the language of the page", async (code, key) => {
  jest.mocked(subscribeToStatusPage).mockResolvedValue({ success: false, code, message: "English text" });
  submitEmail("de");
  const t = getTranslations("de");
  await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(t.toastSubscriptionFailed, { description: t[key] }));
});

it("keeps the exact server message on an English page, and when the server sent no code", async () => {
  jest.mocked(subscribeToStatusPage).mockResolvedValue({ success: false, code: "not_delivered", message: "Failed to send verification email." });
  submitEmail("en");
  await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith("Subscription failed", { description: "Failed to send verification email." }));
  cleanup();
  jest.mocked(subscribeToStatusPage).mockResolvedValue({ success: false, message: "From an older server" });
  submitEmail("de");
  await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(getTranslations("de").toastSubscriptionFailed, { description: "From an older server" }));
});

it.each([["ar", "rtl"], ["ar-SA", "rtl"], ["en", "ltr"]])("lays the tabs out in the direction of the page (%s)", (language, dir) => {
  render(<SubscribeDialog {...props} allowSlackSubscribers language={language} />);
  fireEvent.click(screen.getByRole("button"));
  expect(screen.getByRole("tablist").closest("[dir]")).toHaveAttribute("dir", dir);
});
