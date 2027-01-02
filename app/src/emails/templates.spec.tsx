/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server";
import {
  BaseLayout,
  ExistingAccountEmail,
  TwoFactorChangeEmail,
  PasswordResetEmail,
  EmailVerificationEmail,
  OrganizationInvitationEmail,
  StatusPageVerificationEmail,
  StatusPageWelcomeEmail,
  IncidentNotificationEmail,
  MonitorAlertEmail,
  IncidentUpdateEmail,
  TestEmail,
  SetupNudgeEmail,
  TrialNotificationEmail,
  UsageNotificationEmail,
  OrganizationDeletionEmail,
  OwnershipTransferEmail,
  ownershipTransferSubject,
  alertEmailSubject,
} from "./index";
import { clipPreview, emailLogoUrl, formatEmailTime } from "./base-layout";

// @react-email/render needs a dynamic import Jest cannot run here; static markup is
// enough to check content. Every email must share the BaseLayout chrome.
const FOOTER_MARK = "supercheck.io"; // standard footer or status-page "powered by" link
const cases: Array<[string, React.ReactElement, string[]]> = [
  ["password-reset", <PasswordResetEmail key="a" resetUrl="https://x.io/r?t=1" userEmail="u@x.io" />, ["Reset password", "https://x.io/r?t=1"]],
  ["existing-account", <ExistingAccountEmail key="x" signInUrl="https://x.io/sign-in?invite=1" resetUrl="https://x.io/forgot-password" userEmail="u@x.io" />, ["https://x.io/sign-in?invite=1", "https://x.io/forgot-password", "Google or GitHub"]],
  ["two-factor-disabled", <TwoFactorChangeEmail key="tf" change="disabled" userEmail="u@x.io" resetUrl="https://x.io/forgot-password" />, ["Two-factor authentication is off", "https://x.io/forgot-password", "u@x.io"]],
  ["two-factor-locked", <TwoFactorChangeEmail key="tl" change="locked" userEmail="u@x.io" resetUrl="https://x.io/forgot-password" />, ["Two-factor code entry is paused", "15 minutes", "wrong two-factor codes were entered for u@x.io", "https://x.io/forgot-password"]],
  ["two-factor-admin-reset", <TwoFactorChangeEmail key="tr" change="reset_by_admin" userEmail="u@x.io" resetUrl="https://x.io/forgot-password" />, ["Supercheck support reset two-factor authentication"]],
  ["ownership-new", <OwnershipTransferEmail key="on" recipient="new_owner" organizationName="Acme" otherPersonName="Ada" organizationUrl="https://x.io/org-admin" />, ["Ada transferred this organization to you", "Ada is now an Org Admin", "https://x.io/org-admin"]],
  ["ownership-previous", <OwnershipTransferEmail key="op" recipient="previous_owner" organizationName="Acme" otherPersonName="Grace" organizationUrl="https://x.io/org-admin" />, ["You transferred this organization to Grace", "Only Grace can transfer it back", "https://x.io/org-admin"]],
  ["email-verification", <EmailVerificationEmail key="b" verificationUrl="https://x.io/v" userEmail="u@x.io" />, ["https://x.io/v"]],
  ["org-invitation", <OrganizationInvitationEmail key="c" inviteUrl="https://x.io/i" organizationName="Acme" role="admin" expiresAt={new Date("2027-01-03T10:15:00Z")} />, ["Acme", "https://x.io/i"]],
  ["status-page-verification", <StatusPageVerificationEmail key="d" verificationUrl="https://x.io/sv" statusPageName="Acme Status" />, ["https://x.io/sv", "Acme Status"]],
  ["status-page-welcome", <StatusPageWelcomeEmail key="e" statusPageName="Acme Status" statusPageUrl="https://s.io" unsubscribeUrl="https://s.io/unsub" />, ["https://s.io/unsub", "Acme Status"]],
  ["incident-notification", <IncidentNotificationEmail key="f" statusPageName="Acme Status" statusPageUrl="https://s.io" incidentName="DB down" incidentStatus="investigating" incidentImpact="major" incidentDescription="Looking" affectedComponents={["API"]} updateTimestamp="now" unsubscribeUrl="https://s.io/unsub" />, ["DB down", "https://s.io/unsub", "API"]],
  ["monitor-alert", <MonitorAlertEmail key="g" title="Down" message="API down" fields={[{ title: "Monitor", value: "API" }]} footer="Supercheck Monitoring System" type="failure" incidentsUrl="https://app.io/incidents" />, ["API down", "View incidents", "https://app.io/incidents"]],
  ["incident-update", <IncidentUpdateEmail key="h" event="created" incidentNumber={7} title="Checkout failing" severity="sev1" statusLabel="Open" serviceName="Checkout" detail="<b>x</b>" incidentUrl="https://app.io/incidents/7" assigneeName="Ada" actorName="Grace" />, ["Open incident #7", "SEV1", "Checkout failing", "&lt;b&gt;x&lt;/b&gt;", "https://app.io/incidents/7", "Incident details", "Ada", "Grace", "Supercheck"]],
  ["setup-nudge", <SetupNudgeEmail key="sn" organizationName="Acme" setupUrl="https://x.io/setup" unsubscribeUrl="https://x.io/unsub" />, ["No monitor is running yet", "Acme", "Start monitoring", "https://x.io/setup", "Unsubscribe from setup emails", "https://x.io/unsub"]],
  ["test-email", <TestEmail key="i" />, ["Supercheck"]],
];

describe("email templates", () => {
  it.each(cases)("%s renders content inside the shared layout", (_name, el, expected) => {
    const html = renderToStaticMarkup(el);
    for (const s of expected) expect(html).toContain(s);
    expect(html).toContain('class="sc-container"');
    expect(html.toLowerCase()).toContain(FOOTER_MARK);
  });

  it.each(cases)("%s uses the neutral header", (_name, el) => {
    const html = renderToStaticMarkup(el);
    expect(html).toContain("background:#1f2937");
    for (const bad of ["#b91c1c", "#15803d", "#b45309", "#1d4ed8"]) expect(html).not.toContain(`background:${bad}`);
  });

  it("monitor alert: recovery says Recovered/Resolved and has no incidents button", () => {
    const html = renderToStaticMarkup(
      <MonitorAlertEmail title="Up" message="ok" fields={[]} footer="x" type="recovery" incidentsUrl="https://app.io/incidents" />,
    );
    expect(html).toContain("Recovered");
    expect(html).toContain("Resolved");
    expect(html).not.toContain("View incidents");
  });

  it("monitor alert: a plain pass says Passed, not Recovered or Resolved", () => {
    const html = renderToStaticMarkup(
      <MonitorAlertEmail title="Job Completed - x" message="ok" fields={[]} footer="x" type="success" incidentsUrl="https://app.io/incidents" />,
    );
    expect(html).toContain("Passed");
    expect(html).not.toContain("Recovered");
    expect(html).not.toContain("Resolved");
    expect(html).not.toContain("View incidents");
  });

  it("monitor alert: links only http(s) field values", () => {
    const html = renderToStaticMarkup(
      <MonitorAlertEmail
        title="Down"
        message="m"
        footer="x"
        type="failure"
        fields={[
          { title: "URL", value: "https://example.com/health" },
          { title: "Link", value: "javascript:alert(1)" },
        ]}
      />,
    );
    expect(html).toContain('href="https://example.com/health"');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("javascript:alert(1)");
  });

  it("every email uses the same neutral header, whatever the severity", () => {
    const failure = renderToStaticMarkup(<MonitorAlertEmail title="Down" message="m" fields={[]} footer="x" type="failure" />);
    const recovery = renderToStaticMarkup(<MonitorAlertEmail title="Up" message="m" fields={[]} footer="x" type="recovery" />);
    const header = (html: string) => /background:(#[0-9a-f]{6})/i.exec(html)?.[1];
    expect(header(failure)).toBe("#1f2937");
    expect(header(recovery)).toBe("#1f2937");
    for (const bad of ["#b91c1c", "#15803d", "#b45309"]) {
      expect(failure).not.toContain(`background:${bad}`);
      expect(recovery).not.toContain(`background:${bad}`);
    }
  });
});

describe("email consistency", () => {
  const render = (el: React.ReactElement) => renderToStaticMarkup(el);

  it("alertEmailSubject follows [Supercheck] <Event>: <name>", () => {
    expect(alertEmailSubject("Job Failed - Nightly")).toBe("[Supercheck] Job failed: Nightly");
    expect(alertEmailSubject("SSL Certificate Renewed - Shop API")).toBe("[Supercheck] SSL certificate renewed: Shop API");
    expect(alertEmailSubject("Test alert")).toBe("[Supercheck] Test alert");
  });

  it("monitor alert: info badge is blue, not the warning amber", () => {
    const html = render(<MonitorAlertEmail title="t" message="m" fields={[]} footer="x" type="info" />);
    expect(html).toContain("background-color:#dbeafe");
    expect(html).not.toContain("background-color:#fef3c7");
  });

  it("details values keep line breaks (pre-wrap)", () => {
    const html = render(<MonitorAlertEmail title="t" message="m" footer="x" type="failure" fields={[{ title: "Error", value: "a\nb" }]} />);
    expect(html).toContain("white-space:pre-wrap");
  });

  it("auth emails use the neutral header and do not repeat it as a heading", () => {
    const reset = render(<PasswordResetEmail resetUrl="https://x.io/r" userEmail="u@x.io" />);
    expect(reset).toContain("#1f2937");
    expect(reset).not.toContain("Reset Your Password");
    const verify = render(<EmailVerificationEmail verificationUrl="https://x.io/v" userEmail="u@x.io" />);
    expect(verify).not.toContain("#15803d");
    expect(verify).not.toContain("Verify Your Email<");
  });

  it("password reset greets by name when one is available, like the verify email", () => {
    expect(render(<PasswordResetEmail resetUrl="https://x.io/r" userEmail="u@x.io" userName="Ada" />)).toContain(
      "Hi Ada,",
    );
    expect(render(<PasswordResetEmail resetUrl="https://x.io/r" userEmail="u@x.io" />)).toContain("Hi,");
  });

  it("invitation shows a human role label and never renders project names as markup", () => {
    const html = render(
      <OrganizationInvitationEmail inviteUrl="https://x.io/i" organizationName="Acme" role="PROJECT_EDITOR" projectNames={["<img src=x onerror=1>"]} expiresAt={new Date("2027-01-03T10:15:00Z")} />,
    );
    expect(html).toContain("Project editor");
    expect(html).not.toContain("PROJECT_EDITOR");
    expect(html).toContain("img src=x onerror=1");
    expect(html).not.toContain("<img src=x");
  });

  it("BaseLayout sets lang and dir from the language (RTL for Arabic)", () => {
    expect(render(<BaseLayout preview="p" title="T" lang="ar">x</BaseLayout>)).toContain('dir="rtl" lang="ar"');
    expect(render(<BaseLayout preview="p" title="T">x</BaseLayout>)).toContain('dir="ltr" lang="en"');
  });

  it("status-page welcome and verification do not promise maintenance emails", () => {
    const welcome = render(<StatusPageWelcomeEmail statusPageName="ZZPage" statusPageUrl="https://s.io" unsubscribeUrl="https://s.io/u" />);
    const verify = render(<StatusPageVerificationEmail statusPageName="ZZPage" verificationUrl="https://s.io/v" />);
    for (const html of [welcome, verify]) expect(html.toLowerCase()).not.toContain("maintenance");
    expect(welcome).toContain("ZZPage</strong>.");
  });

  it("trial email shows a Manage billing link only when a billing URL is given", () => {
    const t = { organizationName: "A", kind: "ending" as const, daysRemaining: 3, subscribeUrl: "https://app.io/subscribe" };
    expect(render(<TrialNotificationEmail {...t} />)).not.toContain("Manage billing");
    const html = render(<TrialNotificationEmail {...t} manageBillingUrl="https://app.io/b" />);
    expect(html).toContain("Manage billing");
    expect(html).toContain('href="https://app.io/b"');
  });
});

describe("email shell rules", () => {
  const render = renderToStaticMarkup;
  const org = "Acme's \"Org\" & Co";

  it("escapes names exactly once (no double-escaped apostrophes)", () => {
    const html = render(
      <OrganizationInvitationEmail inviteUrl="https://x.io/i" organizationName={org} role="admin" expiresAt={new Date("2027-01-03T10:15:00Z")} />,
    );
    expect(html).toContain("Acme&#x27;s &quot;Org&quot; &amp; Co");
    expect(html).not.toMatch(/&amp;(#|quot;|amp;)/);
  });

  it("renders the logo from an absolute public URL with decorative alt text", () => {
    const prev = { a: process.env.NEXT_PUBLIC_APP_URL, b: process.env.APP_URL };
    process.env.NEXT_PUBLIC_APP_URL = "https://app.example.com/";
    try {
      const html = render(<TestEmail />);
      expect(html).toContain('src="https://app.example.com/supercheck-logo.png"');
      expect(html).toContain('alt=""');
      expect(html).toContain("<title>");
    } finally {
      if (prev.a === undefined) delete process.env.NEXT_PUBLIC_APP_URL; else process.env.NEXT_PUBLIC_APP_URL = prev.a;
      if (prev.b === undefined) delete process.env.APP_URL; else process.env.APP_URL = prev.b;
    }
  });

  it("logo URL follows the instance app URL and is omitted without one (never supercheck.io)", () => {
    expect(emailLogoUrl({ NEXT_PUBLIC_APP_URL: "https://sc.acme.test/" } as unknown as NodeJS.ProcessEnv)).toBe("https://sc.acme.test/supercheck-logo.png");
    expect(emailLogoUrl({ APP_URL: "http://localhost:3000" } as unknown as NodeJS.ProcessEnv)).toBe("http://localhost:3000/supercheck-logo.png");
    expect(emailLogoUrl({} as NodeJS.ProcessEnv)).toBeUndefined();
    expect(emailLogoUrl({ APP_URL: "not-a-url" } as unknown as NodeJS.ProcessEnv)).toBeUndefined();
    const prev = { a: process.env.NEXT_PUBLIC_APP_URL, b: process.env.APP_URL, c: process.env.BETTER_AUTH_URL };
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.APP_URL;
    delete process.env.BETTER_AUTH_URL;
    try {
      const html = render(<TestEmail />);
      expect(html).not.toContain("<img");
      expect(html).not.toContain("supercheck-logo.png");
      expect(html).toContain("Supercheck");
    } finally {
      if (prev.a !== undefined) process.env.NEXT_PUBLIC_APP_URL = prev.a;
      if (prev.b !== undefined) process.env.APP_URL = prev.b;
      if (prev.c !== undefined) process.env.BETTER_AUTH_URL = prev.c;
    }
  });

  it("usage, trial and deletion emails say why they were sent", () => {
    expect(render(<UsageNotificationEmail organizationName="A" notificationType="usage_80_percent" resourceType="playwright" usageAmount={8} usageLimit={10} usagePercentage={80} billingPageUrl="https://x.io/b" periodEndDate="Dec 1" />)).toContain("you manage billing for this organization");
    expect(render(<TrialNotificationEmail organizationName="A" kind="ending" daysRemaining={3} subscribeUrl="https://x.io/s" />)).toContain("you manage billing for this organization");
    expect(render(<OrganizationDeletionEmail organizationName="A" kind="requested" />)).toContain("owner or admin of this organization");
  });

  it("logo URL prefers an explicit appUrl, then env vars, then no image", () => {
    const prev = { a: process.env.NEXT_PUBLIC_APP_URL, b: process.env.APP_URL, c: process.env.BETTER_AUTH_URL };
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.APP_URL;
    delete process.env.BETTER_AUTH_URL;
    try {
      expect(render(<MonitorAlertEmail title="t" message="m" fields={[]} footer="" type="failure" appUrl="https://explicit.test/" />)).toContain('src="https://explicit.test/supercheck-logo.png"');
      process.env.APP_URL = "https://env.test";
      expect(render(<MonitorAlertEmail title="t" message="m" fields={[]} footer="" type="failure" appUrl="https://explicit.test" />)).toContain("https://explicit.test/supercheck-logo.png");
      expect(render(<MonitorAlertEmail title="t" message="m" fields={[]} footer="" type="failure" />)).toContain("https://env.test/supercheck-logo.png");
      delete process.env.APP_URL;
      expect(render(<MonitorAlertEmail title="t" message="m" fields={[]} footer="" type="failure" />)).not.toContain("<img");
    } finally {
      if (prev.a === undefined) delete process.env.NEXT_PUBLIC_APP_URL; else process.env.NEXT_PUBLIC_APP_URL = prev.a;
      if (prev.b === undefined) delete process.env.APP_URL; else process.env.APP_URL = prev.b;
      if (prev.c === undefined) delete process.env.BETTER_AUTH_URL; else process.env.BETTER_AUTH_URL = prev.c;
    }
  });

  it("detail labels are row headers", () => {
    const html = render(<MonitorAlertEmail title="t" message="m" fields={[{ title: "Monitor", value: "API" }]} footer="" type="failure" />);
    expect(html).toContain('<th scope="row"');
  });

  it("explains why the alert was sent and links to notification settings", () => {
    const html = render(
      <MonitorAlertEmail title="t" message="m" fields={[]} footer="" type="failure" manageUrl="https://app.io/notifications" />,
    );
    expect(html).toContain("You received this alert");
    expect(html).toContain('href="https://app.io/notifications"');
    // Same label as the incident emails' footer link.
    expect(html).toContain("Manage notifications<");
  });

  it("formats times in UTC with an explicit zone", () => {
    expect(formatEmailTime(new Date("2026-11-18T06:02:36Z"))).toBe("Wed, 18 Nov 2026 06:02:36 UTC");
  });

  it("every action email uses the shared primary button", () => {
    const primary = (html: string, href: string) => html.match(new RegExp(`<a[^>]*href="${href}"[^>]*>`))?.[0] ?? "";
    const usage = render(<UsageNotificationEmail organizationName="A" notificationType="usage_80_percent" resourceType="playwright" usageAmount={8} usageLimit={10} usagePercentage={80} billingPageUrl="https://x.io/b" periodEndDate="Dec 1" />);
    const trial = render(<TrialNotificationEmail organizationName="A" kind="ending" daysRemaining={3} subscribeUrl="https://x.io/s" />);
    expect(primary(usage, "https://x.io/b")).toContain("background-color:#111827");
    expect(primary(trial, "https://x.io/s")).toContain("background-color:#111827");
  });

  it("rejects malformed or non-web logo bases and keeps the reason when only reason is given", () => {
    expect(emailLogoUrl({ APP_URL: "https://app host.test" } as unknown as NodeJS.ProcessEnv)).toBeUndefined();
    expect(emailLogoUrl({ APP_URL: "mailto:a@b.test" } as unknown as NodeJS.ProcessEnv)).toBeUndefined();
    expect(render(<BaseLayout preview="p" title="t" showStandardFooter={false} reason="Because reasons.">x</BaseLayout>)).toContain("Because reasons.");
  });

  it("incident email links to notification settings on the incident's origin", () => {
    const paged = <IncidentUpdateEmail event="paged" incidentNumber={1} title="t" severity="sev1" statusLabel="Open" incidentUrl="https://app.io/incidents/7" runbooks={[{ name: "Orders", url: "https://wiki.example.com/o" }]} />;
    expect(render(paged)).toContain('href="https://wiki.example.com/o"');
    expect(render(paged)).toContain("Open runbook");
    const ok = render(<IncidentUpdateEmail event="created" incidentNumber={1} title="t" severity="sev2" statusLabel="Open" incidentUrl="https://app.io/incidents/7" />);
    expect(ok).toContain('href="https://app.io/notifications"');
    expect(render(<IncidentUpdateEmail event="created" incidentNumber={1} title="t" severity="sev2" statusLabel="Open" incidentUrl="not a url" />)).not.toContain("Manage notifications");
    expect(render(<IncidentUpdateEmail event="created" incidentNumber={1} title="t" severity="sev2" statusLabel="Open" incidentUrl="mailto:ops@example.test" />)).not.toContain("null/notifications");
  });

  it("keeps a long preheader padded so the header title does not run on after it", () => {
    const html = render(
      <IncidentUpdateEmail event="escalated" incidentNumber={15} title="Checkout API is failing for customers in every region" severity="sev2" statusLabel="Open" incidentUrl="https://app.io/incidents/15" />,
    );
    // react-email adds its whitespace padding (zero-width non-joiners) only to previews under 150 characters.
    expect(html).toContain("\u200C");
    expect(clipPreview("word ".repeat(40))).toBe(`${"word ".repeat(28).trim()}…`);
    expect(clipPreview("x".repeat(200))).toHaveLength(140);
    expect(clipPreview("short  text")).toBe("short text");
    for (const start of ["", "x"]) expect(clipPreview(start + "\u{1F525}".repeat(200)).isWellFormed()).toBe(true);
    expect(clipPreview(`Down: https://${"a".repeat(200)}`)).toHaveLength(140);
  });
});

it("names the organization in both ownership transfer subjects", () => {
  expect(ownershipTransferSubject({ recipient: "new_owner", organizationName: "Acme" })).toBe("[Supercheck] You now own Acme");
  expect(ownershipTransferSubject({ recipient: "previous_owner", organizationName: "Acme" })).toBe("[Supercheck] Ownership of Acme transferred");
});
