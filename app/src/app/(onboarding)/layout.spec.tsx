/** @jest-environment node */
import { AuthGuard } from "@/components/auth-guard";

jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: jest.fn(async () => null) }));
jest.mock("@/components/auth-guard", () => ({ AuthGuard: () => null }));
jest.mock("@/lib/session", () => ({}));
jest.mock("@/lib/project-context", () => ({}));
jest.mock("@/lib/query-provider", () => ({}));
jest.mock("@/hooks/use-project-context", () => ({}));
jest.mock("@/components/sign-out-button", () => ({}));
jest.mock("@/components/onboarding-organization-selector", () => ({}));
jest.mock("@/components/analytics/posthog-browser", () => ({}));
jest.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(`redirect ${url}`); } }));

import OnboardingLayout from "./layout";

it("hands a signed-out visitor to the guard, which remembers the page they opened", async () => {
  const element = await OnboardingLayout({ children: "plans" });
  expect(element.type).toBe(AuthGuard);
  expect(element.props.initialSession).toBeNull();
  expect(JSON.stringify(element.props.children)).not.toContain("plans");
});
