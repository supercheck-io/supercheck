import { act, fireEvent, render, screen } from "@testing-library/react";
import { LoginForm } from "./login-form";

jest.mock("./social-auth-buttons", () => ({ SocialAuthButtons: () => null }));
jest.mock("./turnstile-captcha", () => ({ TurnstileCaptcha: () => null }));
jest.mock("@/hooks/use-captcha", () => ({ useCaptcha: () => ({ captchaToken: null, captchaError: null, captchaRef: { current: null }, handleCaptchaSuccess: jest.fn(), handleCaptchaError: jest.fn(), handleCaptchaExpire: jest.fn() }) }));
jest.mock("@/hooks/use-app-config", () => ({
  useAppConfig: () => ({ isFetched: true, error: null, isSelfHosted: true, isSignupEnabled: true, isCloudHosted: false, isLoading: false }),
}));

it("links the password error to the password field", async () => {
  render(<LoginForm onSubmit={jest.fn()} isLoading={false} error={null} inviteData={null} inviteToken={null} />);
  // The email field shows how it should be.
  const email = screen.getByLabelText("Email");
  await act(async () => { fireEvent.blur(email); });
  expect(email).toHaveAttribute("aria-invalid", "true");
  const password = screen.getByLabelText("Password");
  await act(async () => { fireEvent.blur(password); });
  expect(await screen.findByText(/password.*required|required.*password|enter.*password/i)).toBeInTheDocument();
  expect(password).toHaveAttribute("aria-invalid", "true");
});
