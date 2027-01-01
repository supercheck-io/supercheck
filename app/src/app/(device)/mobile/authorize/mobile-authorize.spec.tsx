import { fireEvent, render, screen } from "@testing-library/react";

jest.mock("@/lib/auth/sign-out", () => ({ signOutAndClear: jest.fn() }));
import { MobileAuthorize } from "./mobile-authorize";

it("tells the app which server the code is from, so it never goes to another one", async () => {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ redirect_to: "supercheck://auth?code=c&state=s" }) })) as unknown as typeof fetch;
  jest.spyOn(console, "error").mockImplementation(() => undefined); // jsdom cannot open an app's address.
  render(<MobileAuthorize codeChallenge="challenge" state="s" userEmail="maya@example.com" />);
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  const link = await screen.findByRole("link", { name: "Open the app" });
  const answer = new URLSearchParams(link.getAttribute("href")!.split("?")[1]);
  expect(Object.fromEntries(answer)).toEqual({ code: "c", state: "s", iss: window.location.origin });
});
