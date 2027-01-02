import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SignupForm } from "./signup-form";

const social = jest.fn();
const mockConfig = { isGoogleEnabled: true, isFetched: true };
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => mockConfig }));
jest.mock("./social-auth-buttons", () => ({ SocialAuthButtons: (p: { callbackUrl?: string }) => { social(p.callbackUrl); return null; } }));
jest.mock("./turnstile-captcha", () => ({ TurnstileCaptcha: () => null }));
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

const baseProps = {
  onSubmit: jest.fn(),
  isLoading: false,
  error: null,
};

describe("SignupForm email field", () => {
  it("is editable and empty when the invite does not reveal the email", () => {
    render(
      <SignupForm
        {...baseProps}
        inviteToken="tok"
        inviteData={{ organizationName: "Acme", role: "project_editor" }}
      />
    );
    const input = screen.getByTestId("signup-email-input") as HTMLInputElement;
    expect(input).not.toHaveAttribute("readonly");
    expect(input.value).toBe("");
    expect(input).toHaveAttribute("placeholder", "m@example.com");
  });

  it("is prefilled and read-only when the invite includes the email", () => {
    render(
      <SignupForm
        {...baseProps}
        inviteToken="tok"
        inviteData={{ organizationName: "Acme", role: "project_editor", email: "a@b.co" }}
      />
    );
    const input = screen.getByTestId("signup-email-input") as HTMLInputElement;
    expect(input).toHaveAttribute("readonly");
    expect(input.value).toBe("a@b.co");
  });

  it("is editable for self-hosted open registration", () => {
    render(<SignupForm {...baseProps} inviteToken={null} inviteData={null} isSelfHosted />);
    expect(screen.getByTestId("signup-email-input")).not.toHaveAttribute("readonly");
  });

  it("shows the allowed-domains hint to invitees who must type their email", () => {
    render(
      <SignupForm
        {...baseProps}
        inviteToken="tok"
        inviteData={{ organizationName: "Acme", role: "project_viewer" }}
        allowedEmailDomains={["acme.com"]}
      />
    );
    expect(screen.getByText(/Allowed domains: acme\.com/)).toBeInTheDocument();
  });
});

describe("SignupForm invitation sign-in routes", () => {
  beforeEach(() => social.mockClear());

  it("links existing accounts to sign-in with the token and offers social sign-in back to the invite", () => {
    render(<SignupForm {...baseProps} inviteToken="tok" inviteData={{ organizationName: "Acme", role: "project_editor" }} />);
    expect(screen.getByRole("link", { name: /sign in instead/i })).toHaveAttribute("href", "/sign-in?invite=tok");
    expect(social).toHaveBeenLastCalledWith("/invite/tok");
  });

  it("shows no social divider when no social sign-in is set up", () => {
    mockConfig.isGoogleEnabled = false;
    render(<SignupForm {...baseProps} inviteToken="tok" inviteData={{ organizationName: "Acme", role: "project_editor" }} />);
    expect(screen.queryByText("Or continue with")).not.toBeInTheDocument();
    mockConfig.isGoogleEnabled = true;
  });

  it("shows no social buttons without an invitation", () => {
    render(<SignupForm {...baseProps} inviteToken={null} inviteData={null} />);
    expect(social).not.toHaveBeenCalled();
  });
});

describe("SignupForm validation", () => {
  const fill = (name: string, password: string) => {
    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: name } });
    fireEvent.change(screen.getByTestId("signup-email-input"), { target: { value: "jose@example.com" } });
    fireEvent.change(screen.getByLabelText("Create password"), { target: { value: password } });
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
  };

  it.each([
    ["Jose <2>", "Passw0rdX", /Name can only contain letters/],
    ["   ", "Passw0rdX", /Name is required/],
    ["José Müller", "alllowercase", /Password must contain/],
  ])("does not submit the name %p with the password %p", async (name, password, message) => {
    const onSubmit = jest.fn();
    render(<SignupForm {...baseProps} onSubmit={onSubmit} inviteToken={null} inviteData={null} isSelfHosted />);
    fill(name, password);
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  // An error that only goes away on blur moves the button out from under the click that causes the blur.
  it("removes an error as soon as the text is corrected, before the field loses focus", async () => {
    render(<SignupForm {...baseProps} onSubmit={jest.fn()} inviteToken={null} inviteData={null} isSelfHosted />);
    const password = screen.getByLabelText("Create password");
    fireEvent.change(password, { target: { value: "alllowercase" } });
    fireEvent.blur(password);
    expect(await screen.findByText(/Password must contain/)).toBeInTheDocument();
    fireEvent.change(password, { target: { value: "Passw0rdX" } });
    await waitFor(() => expect(screen.queryByText(/Password must contain/)).not.toBeInTheDocument());
  });

  it("submits the checked values", async () => {
    const onSubmit = jest.fn();
    render(<SignupForm {...baseProps} onSubmit={onSubmit} inviteToken={null} inviteData={null} isSelfHosted />);
    fill(" José Müller ", "Passw0rdX");
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][0]).toEqual({ name: "José Müller", email: "jose@example.com", password: "Passw0rdX" });
  });
});
