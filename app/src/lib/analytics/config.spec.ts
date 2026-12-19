import { getAnalyticsBrowserConfig } from "./config";

const headers = (host: string) => new Headers({ host });

describe("getAnalyticsBrowserConfig", () => {
  const originalAppUrl = process.env.APP_URL;
  beforeAll(() => {
    process.env.APP_URL = "https://app.supercheck.io";
  });
  afterAll(() => {
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
  });

  it("is empty without POSTHOG_KEY", () => {
    expect(getAnalyticsBrowserConfig(headers("app.supercheck.io"), {}, false)).toEqual({});
    expect(getAnalyticsBrowserConfig(headers("app.supercheck.io"), { POSTHOG_KEY: "  " }, false)).toEqual({});
  });

  it("is empty on self-hosted installs, even with a key", () => {
    expect(getAnalyticsBrowserConfig(headers("app.supercheck.io"), { POSTHOG_KEY: "phc_x" }, true)).toEqual({});
  });

  it("is empty on status-page and custom-domain hosts", () => {
    expect(getAnalyticsBrowserConfig(headers("status.example.com"), { POSTHOG_KEY: "phc_x" }, false)).toEqual({});
  });

  it("returns the key and host on the cloud app host", () => {
    expect(
      getAnalyticsBrowserConfig(headers("app.supercheck.io"), { POSTHOG_KEY: " phc_x ", POSTHOG_HOST: "https://eu.i.posthog.com" }, false),
    ).toEqual({ key: "phc_x", host: "https://eu.i.posthog.com" });
  });
});
