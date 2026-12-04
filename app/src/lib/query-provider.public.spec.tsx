import { render, screen } from "@testing-library/react";
import { QueryProvider } from "./query-provider";

const mockUseSession = jest.fn(() => ({ data: null, isPending: false }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => mockUseSession() }));
let mockSegments: string[] = [];
jest.mock("next/navigation", () => ({ useSelectedLayoutSegments: () => mockSegments }));

it("never asks for a session on public status pages", async () => {
  mockSegments = ["(public)", "status"];
  render(<QueryProvider><div>status page</div></QueryProvider>);
  await screen.findByText("status page");
  expect(mockUseSession).not.toHaveBeenCalled();
});

it("still checks the session everywhere else", async () => {
  mockSegments = ["(main)", "monitors"];
  render(<QueryProvider><div>app page</div></QueryProvider>);
  await screen.findByText("app page");
  expect(mockUseSession).toHaveBeenCalled();
});
