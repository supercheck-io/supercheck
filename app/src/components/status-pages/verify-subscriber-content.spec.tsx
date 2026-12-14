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
