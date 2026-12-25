/** @jest-environment node */
import { renderSetupNudgeEmail } from "@/lib/email-renderer";

// Real @react-email/render needs a dynamic import Jest cannot run.
jest.mock("@react-email/render", () => {
  const { renderToStaticMarkup } = jest.requireActual("react-dom/server");
  return { plainTextSelectors: [], render: async (el: React.ReactElement) => renderToStaticMarkup(el) };
});

const params = { organizationName: "Acme", setupUrl: "https://app.io/setup", unsubscribeUrl: "https://app.io/email/unsubscribe/t" };

it("renders the nudge with one button, an unsubscribe link and a plain-text part", async () => {
  const email = await renderSetupNudgeEmail(params);
  expect(email.subject).toBe("[Supercheck] No monitor is running yet: Acme");
  expect(email.html).toContain('href="https://app.io/setup"');
  expect(email.html).toContain('href="https://app.io/email/unsubscribe/t"');
  expect(email.text).toContain("nothing is being checked yet");
});
