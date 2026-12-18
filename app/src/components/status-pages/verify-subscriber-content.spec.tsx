import { render, screen } from "@testing-library/react";
import { VerifySubscriberContent } from "./verify-subscriber-content";
import { verifySubscriber } from "@/actions/verify-subscriber";
import { getTranslations } from "@/lib/status-page-translations";

jest.mock("@/actions/verify-subscriber", () => ({ verifySubscriber: jest.fn() }));

const t = getTranslations("en");

it("shows the failure state instead of a spinner when verification throws", async () => {
  (verifySubscriber as jest.Mock).mockRejectedValueOnce(new TypeError("Failed to fetch"));
  render(<VerifySubscriberContent token="tok" />);
  expect(await screen.findByText(t.verificationFailed)).toBeInTheDocument();
});

it("shows a failed verification in the visitor's language and the confirmation in the page's language", async () => {
  const language = jest.spyOn(window.navigator, "language", "get").mockReturnValue("de-DE");
  (verifySubscriber as jest.Mock).mockResolvedValueOnce({ success: false });
  const failed = render(<VerifySubscriberContent token="tok" />);
  expect(await screen.findByText(getTranslations("de").verificationFailed)).toBeInTheDocument();
  failed.unmount();
  language.mockRestore();

  (verifySubscriber as jest.Mock).mockResolvedValueOnce({ success: true, statusPageId: "p", language: "ar" });
  render(<VerifySubscriberContent token="tok" />);
  expect(await screen.findByText(getTranslations("ar").subscriptionVerified)).toBeInTheDocument();
  expect(document.documentElement).toHaveAttribute("dir", "rtl");
});
