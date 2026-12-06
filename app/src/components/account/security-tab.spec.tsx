import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { authClient, useSession } from "@/utils/auth-client";
import { SecurityTab, setupKey } from "./security-tab";

jest.mock("qrcode.react", () => ({ QRCodeSVG: () => <svg data-testid="qr" /> }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("@/utils/auth-client", () => ({
  useSession: jest.fn(),
  signOut: jest.fn(),
  authClient: {
    listAccounts: jest.fn(),
    $fetch: jest.fn(),
    $store: { notify: jest.fn() },
    twoFactor: { enable: jest.fn(), verifyTotp: jest.fn() },
  },
}));

const session = (twoFactorEnabled: boolean, impersonatedBy: string | null = null) =>
  jest.mocked(useSession).mockReturnValue({ data: { user: { twoFactorEnabled }, session: { impersonatedBy } } } as never);
const URI = "otpauth://totp/Supercheck:a?secret=JBSWY3DPEHPK3PXPJBSW&issuer=Supercheck";

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(authClient.listAccounts).mockResolvedValue({ data: [{ providerId: "credential" }] } as never);
});

it("groups the setup key in fours", () => {
  expect(setupKey(URI)).toBe("JBSW Y3DP EHPK 3PXP JBSW");
  expect(setupKey("not a uri")).toBe("");
});

it("sets up with the password, verifies a code, then shows backup codes until saved", async () => {
  session(false);
  jest.mocked(authClient.twoFactor.enable).mockResolvedValue({ data: { totpURI: URI, backupCodes: ["aaaaa-bbbbb", "ccccc-ddddd"] }, error: null } as never);
  jest.mocked(authClient.twoFactor.verifyTotp).mockResolvedValue({ data: {}, error: null } as never);
  render(<SecurityTab />);
  const setup = await screen.findByRole("button", { name: "Set up two-factor authentication" });
  await waitFor(() => expect(setup).toBeEnabled());
  fireEvent.click(setup);
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "pw" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  expect(await screen.findByTestId("qr")).toBeInTheDocument();
  expect(authClient.twoFactor.enable).toHaveBeenCalledWith({ password: "pw" });
  fireEvent.change(screen.getByLabelText("Enter the 6-digit code it shows"), { target: { value: "12a3456" } });
  fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
  expect(await screen.findByText("aaaaa-bbbbb")).toBeInTheDocument();
  expect(authClient.twoFactor.verifyTotp).toHaveBeenCalledWith({ code: "123456" });
  expect(screen.getByRole("button", { name: "Done" })).toBeDisabled();
  fireEvent.click(screen.getByLabelText("I saved my backup codes"));
  expect(screen.getByRole("button", { name: "Done" })).toBeEnabled();
});

it("turning off sends the password and a code, then refreshes the session", async () => {
  session(true);
  jest.mocked(authClient.$fetch).mockResolvedValue({ data: { status: true }, error: null } as never);
  render(<SecurityTab />);
  const turnOff = await screen.findByRole("button", { name: "Turn off" });
  await waitFor(() => expect(turnOff).toBeEnabled());
  fireEvent.click(turnOff);
  fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "pw" } });
  fireEvent.change(screen.getByLabelText("Authentication or backup code"), { target: { value: " 123456 " } });
  fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
  await waitFor(() =>
    expect(authClient.$fetch).toHaveBeenCalledWith("/two-factor/disable", { method: "POST", body: { password: "pw", code: "123456" } }),
  );
  await waitFor(() => expect(authClient.$store.notify).toHaveBeenCalledWith("$sessionSignal"));
});

it("asks a user without a password to sign in again when the session is old", async () => {
  session(false);
  jest.mocked(authClient.listAccounts).mockResolvedValue({ data: [{ providerId: "github" }] } as never);
  jest.mocked(authClient.twoFactor.enable).mockResolvedValue({ data: null, error: { code: "SESSION_NOT_FRESH" } } as never);
  render(<SecurityTab />);
  const setup = await screen.findByRole("button", { name: "Set up two-factor authentication" });
  await waitFor(() => expect(setup).toBeEnabled());
  fireEvent.click(setup);
  expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  expect(await screen.findByRole("button", { name: "Sign in again" })).toBeInTheDocument();
});

it("hides the controls while impersonating", async () => {
  session(true, "admin");
  render(<SecurityTab />);
  expect(await screen.findByText(/can't be viewed or changed while impersonating/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Turn off" })).not.toBeInTheDocument();
});

it("does not treat a failed account lookup as passwordless, and retries it", async () => {
  session(true);
  jest.mocked(authClient.listAccounts)
    .mockResolvedValueOnce({ data: null, error: { status: 500 } } as never)
    .mockResolvedValueOnce({ data: [{ providerId: "credential" }] } as never);
  render(<SecurityTab />);
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Turn off" })).toBeEnabled());
  expect(screen.queryByText(/Couldn.t load your sign-in methods/)).not.toBeInTheDocument();
  expect(authClient.listAccounts).toHaveBeenCalledTimes(2);
});

it("asks the dialog to stay open while setup codes are on screen", async () => {
  session(false);
  const onGuardChange = jest.fn();
  jest.mocked(authClient.twoFactor.enable).mockResolvedValue({ data: { totpURI: URI, backupCodes: ["aaaaa-bbbbb"] }, error: null } as never);
  render(<SecurityTab onGuardChange={onGuardChange} />);
  const setup = await screen.findByRole("button", { name: "Set up two-factor authentication" });
  await waitFor(() => expect(setup).toBeEnabled());
  expect(onGuardChange).toHaveBeenLastCalledWith(false);
  fireEvent.click(setup);
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "pw" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByTestId("qr");
  expect(onGuardChange).toHaveBeenLastCalledWith(true);
});
