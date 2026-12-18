import { posthogConfig, scrubEvent, scrubPath, scrubUrl, type CaptureResult } from "./posthog-privacy";

const event = (name: string, properties: Record<string, unknown>): CaptureResult => ({
  uuid: "u1",
  event: name,
  properties: { token: "phc_test", distinct_id: "$posthog_cookieless", ...properties },
  timestamp: new Date(0),
});

describe("posthog privacy", () => {
  it("keeps origin and path only, with ids replaced", () => {
    expect(scrubUrl("https://app.supercheck.io/monitors/0192f0a1-1b2c-7d3e-8f40-123456789abc?tab=results#log")).toBe(
      "https://app.supercheck.io/monitors/:id",
    );
    expect(scrubUrl("https://user:pass@example.com/reset-password/abcdEFGH1234ijkl5678?token=x")).toBe(
      "https://example.com/reset-password/:id",
    );
    expect(scrubPath("/runs/42/report")).toBe("/runs/:id/report");
    expect(scrubPath("/sign-in")).toBe("/sign-in");
    expect(scrubUrl("not a url")).toBeUndefined();
  });

  it("drops events that are not page views or funnel events", () => {
    for (const name of ["$autocapture", "$identify", "$exception", "$snapshot", "$web_vitals", "$rageclick", "custom"]) {
      expect(scrubEvent(event(name, {}))).toBeNull();
    }
    expect(scrubEvent(null)).toBeNull();
  });

  it("keeps only named properties and scrubs URLs, referrers and campaign tags", () => {
    const out = scrubEvent(
      event("signup_finished", {
        $current_url: "https://app.supercheck.io/setup?utm_source=LinkedIn&email=a@b.c",
        $pathname: "/setup",
        $host: "app.supercheck.io",
        $referrer: "https://www.linkedin.com/feed/?trk=abc",
        $referring_domain: "www.linkedin.com",
        $session_entry_url: "https://app.supercheck.io/setup?utm_source=linkedin",
        $initial_current_url: "https://x",
        $title: "Monitor prod-db | Supercheck",
        $el_text: "secret",
        $set: { email: "a@b.c" },
        $browser: "Chrome",
        $some_url: "https://app.supercheck.io/tests/0192f0a1-1b2c-7d3e-8f40-123456789abc?x=1",
        utm_source: "LinkedIn",
        utm_campaign: "launch week!",
        gclid: "abc",
        role: "creator",
        referrer_host: "www.linkedin.com",
        url: "https://target-under-test.example",
        script: "await page.goto()",
        headers: { authorization: "x" },
      }),
    );
    expect(out?.properties).toEqual({
      token: "phc_test",
      distinct_id: "$posthog_cookieless",
      $current_url: "https://app.supercheck.io/setup",
      $pathname: "/setup",
      $host: "app.supercheck.io",
      $referring_domain: "www.linkedin.com",
      $browser: "Chrome",
      $some_url: "https://app.supercheck.io/tests/:id",
      utm_source: "linkedin",
      role: "creator",
      referrer_host: "www.linkedin.com",
    });
    expect(out).not.toHaveProperty("$set");
  });

  it("runs cookieless with replay, autocapture, flags and remote scripts off", () => {
    const config = posthogConfig(undefined);
    expect(config).toMatchObject({
      api_host: "https://eu.i.posthog.com",
      cookieless_mode: "always",
      person_profiles: "never",
      autocapture: false,
      disable_session_recording: true,
      disable_surveys: true,
      advanced_disable_flags: true,
      disable_external_dependency_loading: true,
      respect_dnt: true,
    });
    expect(config.before_send).toBe(scrubEvent);
    expect(posthogConfig(" https://us.i.posthog.com ").api_host).toBe("https://us.i.posthog.com");
  });
});
