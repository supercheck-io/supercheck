const mockWarnOnce = jest.fn();
jest.mock("@/lib/deprecated-env", () => ({
  warnDeprecatedEnvOnce: (...args: unknown[]) => mockWarnOnce(...args),
}));

describe("status page domain utilities", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe("normalizeStatusPageDomain", () => {
    it("returns null for empty input", async () => {
      const { normalizeStatusPageDomain } = await import(
        "./status-page-domain"
      );

      expect(normalizeStatusPageDomain(undefined)).toBeNull();
      expect(normalizeStatusPageDomain("")).toBeNull();
      expect(normalizeStatusPageDomain("   ")).toBeNull();
    });

    it("normalizes URL-like values to hostname", async () => {
      const { normalizeStatusPageDomain } = await import(
        "./status-page-domain"
      );

      expect(
        normalizeStatusPageDomain("https://Status.Example.com:8443/path")
      ).toBe("status.example.com");
    });

    it("strips trailing dot from hostname", async () => {
      const { normalizeStatusPageDomain } = await import(
        "./status-page-domain"
      );

      expect(normalizeStatusPageDomain("example.com.")).toBe("example.com");
    });
  });

  describe("getEffectiveStatusPageDomain", () => {
    it("uses STATUS_PAGE_DOMAIN in cloud mode, so a second cloud environment gets its own namespace", async () => {
      delete process.env.SELF_HOSTED;
      process.env.STATUS_PAGE_DOMAIN = "https://Stage.Example.dev/";

      const { getEffectiveStatusPageDomain } = await import(
        "./status-page-domain"
      );

      expect(getEffectiveStatusPageDomain()).toBe("stage.example.dev");
    });

    it("returns cloud default when STATUS_PAGE_DOMAIN is unset in cloud mode", async () => {
      delete process.env.SELF_HOSTED;
      delete process.env.STATUS_PAGE_DOMAIN;

      const { getEffectiveStatusPageDomain } = await import(
        "./status-page-domain"
      );

      expect(getEffectiveStatusPageDomain()).toBe("supercheck.io");
    });

    it("normalizes STATUS_PAGE_DOMAIN in self-hosted mode", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "https://status.example.com:443/";

      const { getEffectiveStatusPageDomain } = await import(
        "./status-page-domain"
      );

      expect(getEffectiveStatusPageDomain()).toBe("status.example.com");
    });

    it("falls back to localhost in self-hosted mode when unset", async () => {
      process.env.SELF_HOSTED = "true";
      delete process.env.STATUS_PAGE_DOMAIN;

      const { getEffectiveStatusPageDomain } = await import(
        "./status-page-domain"
      );

      expect(getEffectiveStatusPageDomain()).toBe("localhost");
    });
  });

  describe("getStatusPageRuntimeConfig", () => {
    it("keeps localhost routing on loopback hosts", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "status.example.com";

      const { getStatusPageRuntimeConfig } = await import(
        "./status-page-domain"
      );

      expect(getStatusPageRuntimeConfig("localhost:3000")).toEqual({
        domain: "localhost",
        customDomainTarget: "localhost",
      });
    });
  });

  describe("getEffectiveStatusPageCnameTarget", () => {
    it("points cloud custom domains at the cname. fallback origin of the status page domain", async () => {
      delete process.env.SELF_HOSTED;
      process.env.STATUS_PAGE_DOMAIN = "status.example.com";

      const { getEffectiveStatusPageCnameTarget } = await import(
        "./status-page-domain"
      );

      expect(getEffectiveStatusPageCnameTarget()).toBe("cname.status.example.com");
    });

    it("does not double the cname. prefix in cloud mode", async () => {
      delete process.env.SELF_HOSTED;
      process.env.STATUS_PAGE_DOMAIN = "cname.example.com";

      const { getEffectiveStatusPageCnameTarget } = await import(
        "./status-page-domain"
      );

      expect(getEffectiveStatusPageCnameTarget()).toBe("cname.example.com");
    });

    it("derives a dedicated target from STATUS_PAGE_DOMAIN in self-hosted mode", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "status.example.com";

      const { getEffectiveStatusPageCnameTarget } = await import(
        "./status-page-domain"
      );

      expect(getEffectiveStatusPageCnameTarget()).toBe(
        "cname.status.example.com"
      );
    });

    it("returns STATUS_PAGE_DOMAIN when it already matches the app hostname", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "status.example.com";
      process.env.APP_URL = "https://status.example.com";

      const { getEffectiveStatusPageCnameTarget } = await import(
        "./status-page-domain"
      );

      expect(getEffectiveStatusPageCnameTarget()).toBe("status.example.com");
    });

    it("continues honoring legacy STATUS_PAGE_CNAME_TARGET for compatibility", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "status.example.com";
      process.env.STATUS_PAGE_CNAME_TARGET = "cname.status.example.com";

      const { getEffectiveStatusPageCnameTarget } = await import(
        "./status-page-domain"
      );

      expect(getEffectiveStatusPageCnameTarget()).toBe(
        "cname.status.example.com"
      );
    });

    it("warns once that STATUS_PAGE_CNAME_TARGET is deprecated, and stays silent without it", async () => {
      mockWarnOnce.mockClear();
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "status.example.com";

      const { getEffectiveStatusPageCnameTarget } = await import("./status-page-domain");
      getEffectiveStatusPageCnameTarget();
      expect(mockWarnOnce).not.toHaveBeenCalled();

      process.env.STATUS_PAGE_CNAME_TARGET = "cname.status.example.com";
      getEffectiveStatusPageCnameTarget();
      expect(mockWarnOnce).toHaveBeenCalledWith("STATUS_PAGE_CNAME_TARGET", "STATUS_PAGE_DOMAIN");
    });

    it("falls back to localhost when STATUS_PAGE_DOMAIN is localhost", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "localhost";

      const { getEffectiveStatusPageCnameTarget } = await import(
        "./status-page-domain"
      );

      expect(getEffectiveStatusPageCnameTarget()).toBe("localhost");
    });
  });

  describe("isPublicStatusPageHostname", () => {
    it("returns false for loopback and single-label hostnames", async () => {
      const { isPublicStatusPageHostname } = await import(
        "./status-page-domain"
      );

      expect(isPublicStatusPageHostname("localhost")).toBe(false);
      expect(isPublicStatusPageHostname("127.0.0.1")).toBe(false);
      expect(isPublicStatusPageHostname("demo.localhost")).toBe(false);
      expect(isPublicStatusPageHostname("preview")).toBe(false);
    });

    it("returns true for public multi-label hostnames", async () => {
      const { isPublicStatusPageHostname } = await import(
        "./status-page-domain"
      );

      expect(isPublicStatusPageHostname("cname.status.example.com")).toBe(
        true
      );
    });
  });

  describe("getStatusPageCustomDomainConfigError", () => {
    it("returns an error when self-hosted defaults still point to localhost", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "localhost";

      const { getStatusPageCustomDomainConfigError } = await import(
        "./status-page-domain"
      );

      expect(getStatusPageCustomDomainConfigError()).toBe(
        "Custom domains require a publicly reachable hostname. Set STATUS_PAGE_DOMAIN to a real DNS hostname instead of localhost."
      );
    });

    it("returns null when STATUS_PAGE_DOMAIN is a public hostname", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "status.example.com";

      const { getStatusPageCustomDomainConfigError } = await import(
        "./status-page-domain"
      );

      expect(getStatusPageCustomDomainConfigError()).toBeNull();
    });
  });

  describe("getStatusPageDomainVerificationTargets", () => {
    it("accepts only the Cloudflare for SaaS target on Cloud", async () => {
      delete process.env.SELF_HOSTED;
      process.env.STATUS_PAGE_DOMAIN = "supercheck.io";
      const { getStatusPageDomainVerificationTargets } = await import("./status-page-domain");
      expect(getStatusPageDomainVerificationTargets()).toEqual(["cname.supercheck.io"]);
    });

    it("includes the primary target and legacy aliases", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "status.example.com";

      const { getStatusPageDomainVerificationTargets } = await import(
        "./status-page-domain"
      );

      expect(getStatusPageDomainVerificationTargets()).toEqual([
        "cname.status.example.com",
        "status.example.com",
        "ingress.status.example.com",
      ]);
    });

    it("does not produce double-prefixed targets when baseDomain starts with cname.", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "cname.example.com";
      process.env.APP_URL = "https://cname.example.com";

      const { getStatusPageDomainVerificationTargets } = await import(
        "./status-page-domain"
      );

      const targets = getStatusPageDomainVerificationTargets();
      expect(targets).not.toContain("cname.cname.example.com");
      expect(targets).toContain("cname.example.com");
    });

    it("does not produce double-prefixed targets when baseDomain starts with ingress.", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "ingress.example.com";
      process.env.APP_URL = "https://ingress.example.com";

      const { getStatusPageDomainVerificationTargets } = await import(
        "./status-page-domain"
      );

      const targets = getStatusPageDomainVerificationTargets();
      expect(targets).not.toContain("ingress.ingress.example.com");
      expect(targets).toContain("ingress.example.com");
    });
  });

  describe("getStatusPageRuntimeConfig - host normalization", () => {
    it("extracts the first host from comma-separated x-forwarded-host", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "status.example.com";

      const { getStatusPageRuntimeConfig } = await import(
        "./status-page-domain"
      );

      expect(
        getStatusPageRuntimeConfig("localhost:3000, proxy.example.com")
      ).toEqual({
        domain: "localhost",
        customDomainTarget: "localhost",
      });
    });

    it("handles single-value host header without commas", async () => {
      process.env.SELF_HOSTED = "true";
      process.env.STATUS_PAGE_DOMAIN = "status.example.com";

      const { getStatusPageRuntimeConfig } = await import(
        "./status-page-domain"
      );

      const result = getStatusPageRuntimeConfig("app.example.com");
      expect(result.domain).toBe("status.example.com");
    });
  });

  describe("isReservedStatusPageHostname", () => {
    it("returns true when hostname matches base domain", async () => {
      const { isReservedStatusPageHostname } = await import(
        "./status-page-domain"
      );

      expect(
        isReservedStatusPageHostname("status.example.com", "status.example.com")
      ).toBe(true);
    });

    it("returns true when hostname is a subdomain of base domain", async () => {
      const { isReservedStatusPageHostname } = await import(
        "./status-page-domain"
      );

      expect(
        isReservedStatusPageHostname(
          "foo.status.example.com",
          "status.example.com"
        )
      ).toBe(true);
    });

    it("returns false for external custom domains", async () => {
      const { isReservedStatusPageHostname } = await import(
        "./status-page-domain"
      );

      expect(
        isReservedStatusPageHostname("status.customer.com", "status.example.com")
      ).toBe(false);
    });

    it("returns false for null or undefined inputs", async () => {
      const { isReservedStatusPageHostname } = await import(
        "./status-page-domain"
      );

      expect(isReservedStatusPageHostname(null, "example.com")).toBe(false);
      expect(isReservedStatusPageHostname(undefined, "example.com")).toBe(false);
      expect(isReservedStatusPageHostname("", "example.com")).toBe(false);
    });

    it("is case-insensitive", async () => {
      const { isReservedStatusPageHostname } = await import(
        "./status-page-domain"
      );

      expect(
        isReservedStatusPageHostname("Status.Example.COM", "status.example.com")
      ).toBe(true);
      expect(
        isReservedStatusPageHostname("ABC.STATUS.EXAMPLE.COM", "status.example.com")
      ).toBe(true);
    });

    it("does not match partial suffix overlaps", async () => {
      const { isReservedStatusPageHostname } = await import(
        "./status-page-domain"
      );

      // "notexample.com" should NOT match base domain "example.com"
      expect(
        isReservedStatusPageHostname("notexample.com", "example.com")
      ).toBe(false);
    });
  });
});

describe("custom-domain route helpers", () => {
  it("decodes the hostname segment and gives an empty name for a malformed escape", () => {
    const { decodeHostnameParam } = jest.requireActual("./status-page-domain");
    expect(decodeHostnameParam("Status.Example.com.")).toBe("status.example.com");
    expect(decodeHostnameParam("%E0%A4%A")).toBe("");
  });

  it("reads the client-facing host like the proxy: first forwarded entry, no port or trailing dot", () => {
    const { requestHostname } = jest.requireActual("./status-page-domain");
    const headers = (values: Record<string, string>) => ({ get: (name: string) => values[name] ?? null });
    expect(requestHostname(headers({ "x-forwarded-host": "Status.Example.com:443, internal:3000" }))).toBe("status.example.com");
    expect(requestHostname(headers({ host: "status.example.com." }))).toBe("status.example.com");
  });
});
