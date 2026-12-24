import { fireEvent, render, screen } from "@testing-library/react";
import { NudgeUnsubscribe } from "./nudge-unsubscribe";

const mockUnsubscribe = jest.fn();
jest.mock("@/actions/unsubscribe-from-nudges", () => ({ unsubscribeFromNudges: (token: string) => mockUnsubscribe(token) }));

beforeEach(() => jest.clearAllMocks());

it("changes nothing on load, says which emails continue, and opts out on the button", async () => {
  mockUnsubscribe.mockResolvedValue({ success: true });
  render(<NudgeUnsubscribe token="t" />);
  expect(mockUnsubscribe).not.toHaveBeenCalled();
  expect(screen.getByText(/trial is ending or has ended/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Unsubscribe" }));
  expect(await screen.findByText("Setup emails are off")).toBeInTheDocument();
  expect(mockUnsubscribe).toHaveBeenCalledWith("t");
});

it("offers another try when it did not work", async () => {
  mockUnsubscribe.mockRejectedValue(new Error("offline"));
  render(<NudgeUnsubscribe token="t" />);
  fireEvent.click(screen.getByRole("button", { name: "Unsubscribe" }));
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Unsubscribe" })).toBeEnabled();
});
