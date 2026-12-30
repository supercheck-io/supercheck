import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { signUp, sendVerificationEmail } from "@/utils/auth-client";
import { reloadProjectContext } from "@/lib/project-navigation";
import SignUpPage from "./page";
import { rememberInviteAccepted, takeInviteAccepted } from "@/lib/auth/invite-accepted";

const push = jest.fn();
const replace = jest.fn();
const VALID_TOKEN = "01a149f7-ce26-70e2-997b-806e9f48d9de";
// Prefixed `mock` so jest.mock factories may reference it.
const mockQuery = { value: `invite=${VALID_TOKEN}` };
const mockHosting = { cloud: true, emailVerification: true, signup: true };

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace }),
  useSearchParams: () => new URLSearchParams(mockQuery.value),
}));
jest.mock("@/utils/auth-client", () => ({
  signUp: { email: jest.fn() },
  sendVerificationEmail: jest.fn(),
}));
jest.mock("@/hooks/use-project-context", () => ({ clearProjectsCache: jest.fn() }));
jest.mock("@/lib/project-navigation", () => ({
  announceProjectChange: jest.fn(),
  reloadProjectContext: jest.fn(),
}));
jest.mock("@/hooks/use-app-config", () => ({
  useAppConfig: () => ({
    isCloudHosted: mockHosting.cloud,
    isSelfHosted: !mockHosting.cloud,
    isFetched: true,
    error: null,
    isSignupEnabled: mockHosting.signup,
    allowedEmailDomains: [],
    emailVerification: mockHosting.emailVerification,
  }),
}));
jest.mock("@/components/auth/turnstile-captcha", () => ({ TurnstileCaptcha: () => null }));
jest.mock("@/hooks/use-captcha", () => ({
  useCaptcha: () => ({
    captchaToken: null,
    captchaError: null,
    captchaRef: { current: null },
    handleCaptchaSuccess: jest.fn(),
    handleCaptchaError: jest.fn(),
    handleCaptchaExpire: jest.fn(),
  }),
}));

describe("sign-up page (cloud invite)", () => {
  const originalFetch = global.fetch;
  const mockSignUp = signUp.email as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockHosting.cloud = true;
    mockHosting.emailVerification = true;
    mockHosting.signup = true;
    mockQuery.value = `invite=${VALID_TOKEN}`;
    // Anonymous viewers get an invite payload without the email.
    global.fetch = jest.fn().mockResolvedValue({
      json: async () => ({
        success: true,
        data: { organizationName: "Acme", role: "project_editor" },
      }),
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  async function submit() {
    render(<SignUpPage />);
    await screen.findByText(/Join Acme/);
    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "Jane Doe" } });
    fireEvent.change(screen.getByTestId("signup-email-input"), {
      target: { value: "Jane@Acme.com " },
    });
    fireEvent.change(screen.getByLabelText("Create password"), { target: { value: "Passw0rdX" } });
    fireEvent.click(screen.getByRole("button", { name: /create account & join/i }));
  }

  it("shows an inline error, not verify-email, when the invite email does not match", async () => {
    mockSignUp.mockResolvedValue({
      error: { status: 403, code: "INVITE_REQUIRED", message: "Sign-up requires an invitation." },
    });
    await submit();
    expect(await screen.findByText(/couldn't find a pending invitation/i)).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
    expect(mockSignUp.mock.calls[0][0].email).toBe("Jane@Acme.com");
  });

  it("shows an error and lets the person try again when the network fails", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockSignUp.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await submit();
    expect(await screen.findByText("An unexpected error occurred. Please try again.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /create account & join/i })).toBeEnabled();
    expect(push).not.toHaveBeenCalled();
  });

  it("ignores a non-UUID invite param: no API call, redirects to sign-in", async () => {
    mockQuery.value = "invite=..%2F..%2Fapi%2Fx";
    render(<SignUpPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/sign-in"));
    expect(global.fetch).not.toHaveBeenCalled();
  });

  describe("redirect to sign-in without an invitation", () => {
    const signed = "response_type=code&client_id=c1&scope=mcp%3Aread&exp=1792580000&sig=abc%2Fd";

    it.each([
      ["a direct visit", "", "/sign-in?intent=start"],
      ["campaign tags", "utm_source=linkedin&utm_medium=social", "/sign-in?utm_source=linkedin&utm_medium=social&intent=start"],
      [
        "campaign tags carried in next",
        `next=${encodeURIComponent("/setup?utm_source=linkedin")}`,
        "/sign-in?utm_source=linkedin&intent=start",
      ],
      [
        "a continuation beside campaign tags",
        `utm_source=linkedin&next=${encodeURIComponent("/device?code=AB-12")}`,
        "/sign-in?utm_source=linkedin&intent=start&next=%2Fdevice%3Fcode%3DAB-12",
      ],
      ["a next that is not allowed", "next=https%3A%2F%2Fevil.example", "/sign-in?intent=start"],
      ["a signed MCP authorization request, unchanged", signed, `/sign-in?${signed}`],
    ])("keeps %s", async (_name, query, expected) => {
      mockQuery.value = query;
      render(<SignUpPage />);
      await waitFor(() => expect(replace).toHaveBeenCalledWith(expected));
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("drops a dead invitation and does not offer a trial", async () => {
      global.fetch = jest.fn().mockResolvedValue({ json: async () => ({ success: false }) }) as unknown as typeof fetch;
      render(<SignUpPage />);
      await waitFor(() => expect(replace).toHaveBeenCalledWith("/sign-in"));
    });

    it("keeps the invitation when it could not be checked", async () => {
      jest.spyOn(console, "error").mockImplementation(() => {});
      global.fetch = jest.fn().mockRejectedValue(new Error("offline")) as unknown as typeof fetch;
      render(<SignUpPage />);
      await waitFor(() => expect(replace).toHaveBeenCalledWith(`/sign-in?invite=${VALID_TOKEN}`));
    });

    it.each([
      [
        "campaign tags and the continuation",
        `invite=${VALID_TOKEN}&utm_source=linkedin&next=${encodeURIComponent("/device?code=AB-12")}`,
        `/sign-in?utm_source=linkedin&next=%2Fdevice%3Fcode%3DAB-12&invite=${VALID_TOKEN}`,
      ],
      ["a signed MCP authorization request, unchanged", `${signed}&invite=${VALID_TOKEN}`, `/sign-in?${signed}&invite=${VALID_TOKEN}`],
    ])("keeps %s when the invitation could not be checked", async (_name, query, expected) => {
      jest.spyOn(console, "error").mockImplementation(() => {});
      global.fetch = jest.fn().mockRejectedValue(new Error("offline")) as unknown as typeof fetch;
      mockQuery.value = query;
      render(<SignUpPage />);
      await waitFor(() => expect(replace).toHaveBeenCalledWith(expected));
    });

    it("does not mention a trial on a self-hosted server with sign-up turned off", async () => {
      mockHosting.cloud = false;
      mockHosting.signup = false;
      mockQuery.value = "";
      render(<SignUpPage />);
      await waitFor(() => expect(replace).toHaveBeenCalledWith("/sign-in"));
    });
  });

  it("still routes a bare 403 (verification gate) to verify-email", async () => {
    mockSignUp.mockResolvedValue({ error: { status: 403, message: "Email not verified" } });
    await submit();
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith(expect.stringContaining("/verify-email?email="))
    );
  });

  describe("self-hosted invite", () => {
    beforeEach(() => {
      mockHosting.cloud = false;
      mockSignUp.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
      (sendVerificationEmail as jest.Mock).mockResolvedValue({ error: null });
      global.fetch = jest.fn(async (_url: string, init?: RequestInit) => ({
        ok: true,
        json: async () =>
          init?.method === "POST"
            ? { success: true, data: { organizationName: "Acme" } }
            : { success: true, data: { organizationName: "Acme", role: "project_editor" } },
      })) as unknown as typeof fetch;
    });

    it("sends a verification email and routes to verify-email when SMTP is configured", async () => {
      await submit();
      await waitFor(() => expect(push).toHaveBeenCalledWith(expect.stringContaining("/verify-email?email=")));
      expect(sendVerificationEmail).toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalledWith(`/api/invite/${VALID_TOKEN}`, { method: "POST" });
    });

    it("still routes to verify-email when the verification email request fails", async () => {
      (sendVerificationEmail as jest.Mock).mockRejectedValue(new TypeError("Failed to fetch"));
      await submit();
      await waitFor(() => expect(push).toHaveBeenCalledWith(expect.stringContaining("/verify-email?email=")));
      expect(push).toHaveBeenCalledWith(expect.stringContaining("&sent=no"));
    });

    it("joins directly without SMTP: no verification email, the invitation is accepted", async () => {
      mockHosting.emailVerification = false;
      rememberInviteAccepted(VALID_TOKEN);
      await submit();
      await waitFor(() => expect(reloadProjectContext).toHaveBeenCalled(), { timeout: 3000 });
      expect(global.fetch).toHaveBeenCalledWith(`/api/invite/${VALID_TOKEN}`, { method: "POST" });
      expect(takeInviteAccepted(VALID_TOKEN)).toBe(false);
      expect(sendVerificationEmail).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalledWith(expect.stringContaining("/verify-email"));
    });
  });
});
