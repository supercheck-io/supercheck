import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LoginForm } from "./login-form";

const mockSocial = jest.fn((_props: { callbackUrl?: string; newUserCallbackUrl?: string }) => null);
jest.mock("./social-auth-buttons", () => ({ SocialAuthButtons: (props: object) => mockSocial(props) }));
jest.mock("./turnstile-captcha", () => ({ TurnstileCaptcha: () => null }));
jest.mock("@/hooks/use-captcha", () => ({ useCaptcha: () => ({ captchaToken: null, captchaError: null, captchaRef: { current: null }, handleCaptchaSuccess: jest.fn(), handleCaptchaError: jest.fn(), handleCaptchaExpire: jest.fn() }) }));
const mockProviders = { github: true, apple: false };
jest.mock("@/hooks/use-app-config", () => ({
  useAppConfig: () => ({ isFetched: true, error: null, isGithubEnabled: mockProviders.github, isGoogleEnabled: true, isAppleEnabled: mockProviders.apple, isSelfHosted: false, isSignupEnabled: true, isCloudHosted: true, isLoading: false, hasSocialAuth: true }),
}));

const base = { onSubmit: jest.fn(), isLoading: false, error: null, inviteData: null, inviteToken: null };

describe("LoginForm on Cloud", () => {
  it("words the page as a free trial when the visitor came from Start free", () => {
    render(<LoginForm {...base} startTrial />);
    expect(screen.getByText("Start your free trial")).toBeInTheDocument();
    expect(screen.getByText(/30 days free, no card required/)).toBeInTheDocument();
  });

  it.each([
    [true, false, "GitHub or Google"],
    [true, true, "GitHub, Google or Apple"],
    [false, true, "Google or Apple"],
    [false, false, "Google"],
  ])("names only the ways to sign in that are on (GitHub %s, Apple %s)", (github, apple, names) => {
    Object.assign(mockProviders, { github, apple });
    render(<LoginForm {...base} startTrial />);
    Object.assign(mockProviders, { github: true, apple: false });
    expect(screen.getByText(new RegExp(`Continue with ${names} to create`))).toBeInTheDocument();
  });

  it("keeps the sign-in wording otherwise", () => {
    render(<LoginForm {...base} />);
    expect(screen.getByText("Welcome to Supercheck")).toBeInTheDocument();
    expect(screen.queryByText("Start your free trial")).not.toBeInTheDocument();
  });

  it("shows the terms and privacy line to new Cloud accounts", () => {
    render(<LoginForm {...base} startTrial />);
    expect(screen.getByRole("link", { name: "Terms of Service" })).toHaveAttribute("href", "https://supercheck.io/terms");
    expect(screen.getByRole("link", { name: "Privacy Policy" })).toHaveAttribute("href", "https://supercheck.io/privacy");
  });

  // The first setup page asks what they came for and whether they want setup emails.
  it.each([
    ["a plain visit", {}, "/", "/setup"],
    ["a campaign link", { attributionPath: "/setup?utm_source=x" }, "/", "/setup?utm_source=x"],
    ["a link that continues somewhere", { nextPath: "/device?code=AB" }, "/device?code=AB", undefined],
    ["a page of an existing workspace", { nextPath: "/on-call" }, "/on-call", "/setup"],
    ["an invitation", { inviteToken: "tok" }, "/invite/tok", undefined],
  ])("sends a new GitHub or Google account to setup from %s, and others where they were going", (_label, props, callbackUrl, newUserCallbackUrl) => {
    render(<LoginForm {...base} {...props} />);
    expect(mockSocial.mock.lastCall?.[0]).toMatchObject({ callbackUrl });
    expect(mockSocial.mock.lastCall?.[0].newUserCallbackUrl).toBe(newUserCallbackUrl);
  });

  it.each([true, false])("tells new accounts about setup reminders (startTrial: %s)", (startTrial) => {
    render(<LoginForm {...base} startTrial={startTrial} />);
    expect(screen.getByText(/we may email you setup reminders or tips\. You can say no during setup or unsubscribe at any time\./)).toBeInTheDocument();
  });

  it("leaves the reminder line out for an invitation, which starts no trial", () => {
    render(<LoginForm {...base} inviteToken="tok" inviteData={{ organizationName: "Acme", role: "project_viewer" }} />);
    expect(screen.getByRole("link", { name: "Privacy Policy" })).toBeInTheDocument();
    expect(screen.queryByText(/setup reminders/)).not.toBeInTheDocument();
  });

  it("lets an invitation win over Start free", () => {
    render(<LoginForm {...base} startTrial inviteToken="tok" inviteData={{ organizationName: "Acme", role: "project_viewer" }} />);
    expect(screen.getByText("Welcome to Acme")).toBeInTheDocument();
    expect(screen.queryByText("Start your free trial")).not.toBeInTheDocument();
  });

  // An error that only goes away on blur moves the button out from under the click that causes the blur.
  it("removes an error as soon as the text is corrected, before the field loses focus", async () => {
    render(<LoginForm {...base} />);
    const password = screen.getByLabelText("Password");
    fireEvent.blur(password);
    expect(await screen.findByText("Password is required")).toBeInTheDocument();
    fireEvent.change(password, { target: { value: "x" } });
    await waitFor(() => expect(screen.queryByText("Password is required")).not.toBeInTheDocument());
  });
});
