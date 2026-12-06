import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { authClient } from "@/utils/auth-client";
import { continueAfterSignIn } from "@/lib/auth/after-sign-in";
import TwoFactorPage from "./page";

const push = jest.fn();
const mockQuery = { value: "" };
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(mockQuery.value),
}));
jest.mock("@/utils/auth-client", () => ({
  authClient: { twoFactor: { verifyTotp: jest.fn(), verifyBackupCode: jest.fn() } },
}));
jest.mock("@/lib/auth/after-sign-in", () => ({ continueAfterSignIn: jest.fn() }));

const verifyTotp = authClient.twoFactor.verifyTotp as jest.Mock;
const verifyBackupCode = authClient.twoFactor.verifyBackupCode as jest.Mock;
const INVITE = "01a149f7-ce26-70e2-997b-806e9f48d9de";

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery.value = "";
});

it("submits a complete authenticator code and continues to the invitation", async () => {
  mockQuery.value = `invite=${INVITE}`;
  verifyTotp.mockResolvedValue({ data: { token: "t" }, error: null });
  render(<TwoFactorPage />);
  fireEvent.change(await screen.findByLabelText("Authentication code"), { target: { value: "12 34 56" } });
  await waitFor(() => expect(verifyTotp).toHaveBeenCalledWith({ code: "123456", trustDevice: false }));
  await waitFor(() => expect(continueAfterSignIn).toHaveBeenCalledWith({ inviteToken: INVITE, nextPath: null, push }));
});

it("keeps the social sign-in continuation and drops a foreign one", async () => {
  verifyTotp.mockResolvedValue({ data: {}, error: null });
  mockQuery.value = `next=${encodeURIComponent("/device?code=ABCD")}`;
  const { unmount } = render(<TwoFactorPage />);
  fireEvent.change(await screen.findByLabelText("Authentication code"), { target: { value: "123456" } });
  await waitFor(() => expect(continueAfterSignIn).toHaveBeenLastCalledWith(expect.objectContaining({ nextPath: "/device?code=ABCD" })));
  unmount();
  mockQuery.value = `next=${encodeURIComponent("https://evil.example")}`;
  render(<TwoFactorPage />);
  fireEvent.change(await screen.findByLabelText("Authentication code"), { target: { value: "123456" } });
  await waitFor(() => expect(continueAfterSignIn).toHaveBeenLastCalledWith(expect.objectContaining({ nextPath: null })));
});

it("says what to do when the code is wrong or the challenge expired", async () => {
  verifyTotp.mockResolvedValueOnce({ data: null, error: { code: "INVALID_CODE" } });
  render(<TwoFactorPage />);
  const input = await screen.findByLabelText("Authentication code");
  fireEvent.change(input, { target: { value: "000000" } });
  expect(await screen.findByRole("alert")).toHaveTextContent("That code didn't work");
  verifyTotp.mockResolvedValueOnce({ data: null, error: { code: "INVALID_TWO_FACTOR_COOKIE" } });
  fireEvent.change(input, { target: { value: "111111" } });
  expect(await screen.findByRole("link", { name: "Sign in again" })).toHaveAttribute("href", "/sign-in");
  expect(continueAfterSignIn).not.toHaveBeenCalled();
});

it("submits backup codes by hand with trust-device when ticked", async () => {
  verifyBackupCode.mockResolvedValue({ data: {}, error: null });
  render(<TwoFactorPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Use a backup code" }));
  fireEvent.change(screen.getByLabelText("Backup code"), { target: { value: " abcde-fghij " } });
  fireEvent.click(screen.getByRole("checkbox"));
  expect(verifyBackupCode).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Verify" }));
  await waitFor(() => expect(verifyBackupCode).toHaveBeenCalledWith({ code: "abcde-fghij", trustDevice: true }));
});
