describe("domain utils", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe("getStatusPageBaseDomain", () => {
    it("prefers the explicit statusPageDomain override and preserves subdomains", async () => {
      const { getStatusPageBaseDomain } = await import("./domain-utils");

      expect(
        getStatusPageBaseDomain(
          undefined,
          "https://supercheck.example.com:443/path"
        )
      ).toBe("supercheck.example.com");
    });

    it("uses STATUS_PAGE_DOMAIN when no override is provided", async () => {
      process.env.STATUS_PAGE_DOMAIN = "https://status.example.com:443/path";

      const { getStatusPageBaseDomain } = await import("./domain-utils");

      expect(getStatusPageBaseDomain()).toBe("status.example.com");
    });
  });

  describe("getStatusPageUrl", () => {
    it("builds URLs from the full configured status page domain", async () => {
      const { getStatusPageUrl } = await import("./domain-utils");

      expect(
        getStatusPageUrl("abc123", undefined, "supercheck.example.com")
      ).toBe("https://abc123.supercheck.example.com");
    });
  });

  describe("getStatusPageHostname", () => {
    it("builds hostnames from the full configured status page domain", async () => {
      const { getStatusPageHostname } = await import("./domain-utils");

      expect(
        getStatusPageHostname("abc123", undefined, "supercheck.example.com")
      ).toBe("abc123.supercheck.example.com");
    });
  });

  describe("getPublicStatusPageUrl", () => {
    it("falls back to the provided status page domain for default public URLs", async () => {
      const { getPublicStatusPageUrl } = await import("./domain-utils");

      expect(
        getPublicStatusPageUrl({
          subdomain: "abc123",
          address: null,
          statusPageDomain: "supercheck.example.com",
        })
      ).toBe("https://abc123.supercheck.example.com");
    });

    it("returns the verified custom domain unchanged", async () => {
      const { getPublicStatusPageUrl } = await import("./domain-utils");

      expect(
        getPublicStatusPageUrl({
          subdomain: "abc123",
          address: null,
          customDomain: "status.customer.com",
          customDomainVerified: true,
          appUrl: "https://app.supercheck.io",
          statusPageDomain: "supercheck.example.com",
        })
      ).toBe("https://status.customer.com");
    });

    it("keeps localhost links on the current origin during local development", async () => {
      const { getPublicStatusPageUrl } = await import("./domain-utils");

      expect(
        getPublicStatusPageUrl({
          subdomain: "abc123",
          address: null,
          appUrl: "http://localhost:3000",
          statusPageDomain: "status.example.com",
        })
      ).toBe("http://localhost:3000/status/abc123");
    });

    it("prefers localhost previews over verified custom domains during local development", async () => {
      const { getPublicStatusPageUrl } = await import("./domain-utils");

      expect(
        getPublicStatusPageUrl({
          subdomain: "abc123",
          address: null,
          customDomain: "status.customer.com",
          customDomainVerified: true,
          appUrl: "http://localhost:3000",
          statusPageDomain: "status.example.com",
        })
      ).toBe("http://localhost:3000/status/abc123");
    });
  });

  describe("formatStatusPageUrlForDisplay", () => {
    it("shows host and path for localhost status page URLs", async () => {
      const { formatStatusPageUrlForDisplay } = await import("./domain-utils");

      expect(
        formatStatusPageUrlForDisplay("http://localhost:3000/status/abc123")
      ).toBe("localhost:3000/status/abc123");
    });
  });

  describe("the chosen address", () => {
    const page = { subdomain: "abc123", customDomain: "status.harborgoods.com", appUrl: "https://app.supercheck.io", statusPageDomain: "supercheck.io" };

    it("names the page instead of the generated one, after a verified custom domain", async () => {
      const { getPublicStatusPageUrl } = await import("./domain-utils");
      expect(getPublicStatusPageUrl({ ...page, address: "harbor-goods" })).toBe("https://harbor-goods.supercheck.io");
      expect(getPublicStatusPageUrl({ ...page, address: null })).toBe("https://abc123.supercheck.io");
      expect(getPublicStatusPageUrl({ ...page, address: "harbor-goods", customDomainVerified: true })).toBe("https://status.harborgoods.com");
      expect(getPublicStatusPageUrl({ ...page, address: "harbor-goods", appUrl: "http://localhost:3000" })).toBe("http://localhost:3000/status/harbor-goods");
    });
  });

  it.each([["supercheck.io", true], ["pages.example.com:443", true], ["localhost", false], ["app.localhost", false], ["10.0.0.1", false], ["::1", false], ["intranet", false], [undefined, false]])("tells whether %s is on the public internet", async (name, expected) => {
    const { isPublicHostname } = await import("./domain-utils");
    expect(isPublicHostname(name)).toBe(expected);
  });
});
