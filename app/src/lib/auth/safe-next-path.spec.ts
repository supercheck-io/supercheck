import {
  currentNextPath,
  withNextPath,
  buildDeviceReturnPath,
  buildOAuthResumePath,
  isOAuthResumePath,
  sanitizeNextPath,
  signUpNextPath,
  sanitizeChallengeNext,
} from "./safe-next-path";

describe("sanitizeNextPath", () => {
  it.each([
    ["/device", "/device"],
    ["/org-admin", "/org-admin"],
    ["/switch-organization?org=01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c", "/switch-organization?org=01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c"],
    [encodeURIComponent("/switch-organization?org=01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c&tab=members"), "/switch-organization?org=01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c&tab=members"],
    ["/device?code=BCDF-GHJK", "/device?code=BCDF-GHJK"],
    ["/setup", "/setup"],
    ["/notification-run/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c", "/notification-run/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c"],
    ["/report/run/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c", "/report/run/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c"],
    ["/report/monitor/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c?report=01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c", "/report/monitor/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c?report=01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c"],
    ["/notification-monitor/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c?report=01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c", "/notification-monitor/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c?report=01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c"],
    ["/setup/welcome", "/setup/welcome"],
    ["/setup?utm_source=X&utm_medium=social&ref=t.co", "/setup?utm_source=x&utm_medium=social&ref=t.co"],
    ["/setup?utm_source=x&next=https://evil.example&evil=1", "/setup?utm_source=x"],
    ["/setup?project=01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c", "/setup?project=01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c"],
    [encodeURIComponent("/device?code=BCDF-GHJK"), "/device?code=BCDF-GHJK"],
    ...["/incidents", "/incidents?tab=alerts", "/incidents/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c", "/on-call", "/jobs", "/monitors/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c", "/org-admin?tab=subscription", "/subscribe"].map((path) => [path, path]),
  ])("accepts %s", (input, expected) => {
    expect(sanitizeNextPath(input)).toBe(expected);
  });

  it.each([
    null,
    undefined,
    "",
    "https://evil.example/device",
    "//evil.example/device",
    "/\\evil.example",
    "/%2F%2Fevil.example",
    "/device/../admin",
    "/device?code=x&next=https://evil.example",
    "/device?code=%0d%0aSet-Cookie:x",
    "/dashboard",
    "/devices",
    "/incidents/../admin",
    "/incidents?tab=alerts&next=https://evil.example",
    "/on-call/x",
    "/org-admin?tab=//evil.example",
    "/notification-run/../admin",
    "/report/run/../admin",
    "/notification-run/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c?next=https://evil.example",
    "/notification-monitor/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c?report=/../x",
    "/setup/other",
    "/setup?utm_source=%3Cscript%3E",
    `/setup?utm_source=x&utm_term=${"a".repeat(1000)}`,
    "/setup?ref=evil.com/path",
    "/setup?project=x",
    "/setup?project=01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c&next=https://evil.example",
    "/setup/welcome?x=1",
    "/device#frag",
    "/" + "a".repeat(80),
    "%E0%A4%A",
  ])("rejects %p", (input) => {
    expect(sanitizeNextPath(input as string | null | undefined)).toBeNull();
  });
});

describe("sanitizeNextPath: pre-filled monitor form from the free tools", () => {
  // What the tools page builds: values encoded once, then the whole path encoded again.
  const built = (url: string, extra = "") =>
    `/monitors/create?type=website&url=${encodeURIComponent(url)}&name=${encodeURIComponent(new URL(url).hostname)}${extra}`;
  // The browser decodes the outer layer; the app reads searchParams.get("next").
  const afterBrowser = (path: string) =>
    new URL(`https://app.example/sign-in?next=${encodeURIComponent(path)}`).searchParams.get("next");

  it.each([
    "https://ex.com/",
    "https://ex.com/a?b=1&c=2",
    "https://ex.com/a#frag",
    "https://ex.com/a+b%20c",
    "https://ex.com/100%",
    "https://en.wikipedia.org/wiki/Foo_(bar)/",
    "https://ex.com/a*b!c'd",
  ])("round-trips %s with its values still encoded", (url) => {
    const path = built(url);
    const next = afterBrowser(path);
    expect(sanitizeNextPath(next)).toBe(path);
    const params = new URLSearchParams(path.split("?")[1]);
    expect(params.get("url")).toBe(url);
    expect([...params.keys()]).toEqual(["type", "url", "name"]);
  });

  it("accepts the form URLSearchParams re-serializes to (the wizard rewrites the query on mount)", () => {
    const params = new URLSearchParams({ type: "website", url: "https://ex.com/a_(b)*", name: "ex.com" });
    const path = `/monitors/create?${params.toString()}`;
    expect(sanitizeNextPath(path)).toBe(path);
  });

  it("accepts + (a space as URLSearchParams writes it) and the type-only form", () => {
    expect(sanitizeNextPath("/monitors/create?type=website&url=https%3A%2F%2Fex.com%2F&name=My+site")).not.toBeNull();
    expect(sanitizeNextPath("/monitors/create?type=website")).toBe("/monitors/create?type=website");
    expect(sanitizeNextPath("/monitors/create?type=website&name=x")).toBeNull();
  });

  it("accepts http_request with a HEAD method", () => {
    const path = `/monitors/create?type=http_request&url=${encodeURIComponent("https://api.ex.com/h")}&name=api.ex.com&method=HEAD`;
    expect(sanitizeNextPath(path)).toBe(path);
  });

  it.each([
    ["an unknown type", "/monitors/create?type=ping_host&url=x.com"],
    ["an extra parameter", `/monitors/create?type=website&url=x.com&next=${encodeURIComponent("//evil.example")}`],
    ["a decoded ampersand in a value", "/monitors/create?type=website&url=https://x.com/?a=1&b=2"],
    ["a fragment", "/monitors/create?type=website&url=x.com#x"],
    ["a protocol-relative prefix", "//monitors/create?type=website&url=x.com"],
    ["a javascript: value", "/monitors/create?type=website&url=javascript:alert(1)"],
    ["a POST method", "/monitors/create?type=http_request&url=x.com&method=POST"],
    ["parameters out of order", "/monitors/create?url=x.com&type=website"],
    ["a url over the cap", `/monitors/create?type=website&url=${"a".repeat(6201)}`],
    ["a name over the cap", `/monitors/create?type=website&url=x.com&name=${"a".repeat(301)}`],
    ["the whole path doubly encoded", encodeURIComponent("/monitors/create?type=website&url=x.com")],
  ])("rejects %s", (_name, input) => {
    expect(sanitizeNextPath(input)).toBeNull();
  });

  it("resumes the mobile app's sign-in only with a well-formed challenge and state", () => {
    const path = `/mobile/authorize?code_challenge=${"a".repeat(43)}&state=${"b".repeat(22)}`;
    expect(sanitizeNextPath(path)).toBe(path);
    expect(sanitizeNextPath("/account/delete")).toBe("/account/delete");
    for (const bad of [`${path}&redirect_uri=https://evil.example`, path.replace("a".repeat(43), "short"), "/mobile/authorize", "/account/delete?x=1"]) {
      expect(sanitizeNextPath(bad)).toBeNull();
    }
  });

  it("keeps the 128 cap for every other path", () => {
    expect(sanitizeNextPath(`/device?code=${"A".repeat(130)}`)).toBeNull();
  });
});

describe("withNextPath and currentNextPath", () => {
  const monitor = "/monitors/create?type=website&url=https%3A%2F%2Fex.com%2F&name=ex.com";
  it("appends only a valid continuation", () => {
    expect(withNextPath("/subscribe", monitor)).toBe(`/subscribe?next=${encodeURIComponent(monitor)}`);
    expect(withNextPath("https://app.example/billing/success?checkout_id={CHECKOUT_ID}", monitor)).toBe(
      `https://app.example/billing/success?checkout_id={CHECKOUT_ID}&next=${encodeURIComponent(monitor)}`,
    );
    expect(withNextPath("/subscribe", "/dashboard")).toBe("/subscribe");
    expect(withNextPath("/subscribe", "https://evil.example")).toBe("/subscribe");
    expect(withNextPath("/subscribe", undefined)).toBe("/subscribe");
  });

  it("returns to the page when its query is not allowed", () => {
    const id = "018f0000-0000-7000-8000-000000000001";
    expect(withNextPath("/sign-in", `/copilot?incident=${id}`)).toBe(`/sign-in?next=${encodeURIComponent(`/copilot?incident=${id}`)}`);
    expect(withNextPath("/sign-in", "/incidents?new=1")).toBe("/sign-in?next=%2Fincidents");
    expect(withNextPath("/sign-in", "/services?view=map&x=https://evil.example")).toBe("/sign-in?next=%2Fservices");
    for (const path of ["//evil.example?next=/jobs", "/evil?x=/jobs", "/mobile/authorize?code_challenge=x", "https://evil.example/jobs?x=1", "/jobs/..//evil?x"])
      expect(withNextPath("/sign-in", path)).toBe("/sign-in");
  });
  it("reads and sanitizes next from the current URL", () => {
    window.history.pushState({}, "", `/subscribe?next=${encodeURIComponent(monitor)}`);
    expect(currentNextPath()).toBe(monitor);
    window.history.pushState({}, "", "/subscribe?next=%2F%2Fevil.example");
    expect(currentNextPath()).toBeNull();
    window.history.pushState({}, "", "/");
  });
});

describe("buildDeviceReturnPath", () => {
  it("only embeds well-formed codes", () => {
    expect(buildDeviceReturnPath("BCDF-GHJK")).toBe("/device?code=BCDF-GHJK");
    expect(buildDeviceReturnPath("a&b=c")).toBe("/device");
    expect(buildDeviceReturnPath(undefined)).toBe("/device");
  });
});

describe("buildOAuthResumePath", () => {
  const signed = (extra: Record<string, string> = {}) =>
    new URLSearchParams({
      response_type: "code",
      client_id: "client-1",
      redirect_uri: "http://127.0.0.1:8765/callback",
      exp: "1792580000",
      sig: "abc123",
      ...extra,
    });

  it("replays a signed authorization request against the authorize endpoint", () => {
    const params = signed();
    expect(buildOAuthResumePath(params)).toBe(`/api/auth/oauth2/authorize?${params.toString()}`);
  });

  it("always targets the fixed authorize path, whatever else the query carries", () => {
    const path = buildOAuthResumePath(signed({ next: "https://evil.example", callbackURL: "//evil.example" }));
    expect(path?.startsWith("/api/auth/oauth2/authorize?")).toBe(true);
    expect(new URL(path as string, "https://app.example").origin).toBe("https://app.example");
  });

  it.each([
    ["no response_type", (p: URLSearchParams) => p.delete("response_type")],
    ["a non-code response_type", (p: URLSearchParams) => p.set("response_type", "token")],
    ["no client_id", (p: URLSearchParams) => p.delete("client_id")],
    ["an empty client_id", (p: URLSearchParams) => p.set("client_id", "")],
    ["no signature", (p: URLSearchParams) => p.delete("sig")],
    ["no expiry", (p: URLSearchParams) => p.delete("exp")],
  ])("returns null with %s", (_name, mutate) => {
    const params = signed();
    mutate(params);
    expect(buildOAuthResumePath(params)).toBeNull();
  });

  it("returns null for an oversized query and for missing params", () => {
    expect(buildOAuthResumePath(signed({ state: "x".repeat(5000) }))).toBeNull();
    expect(buildOAuthResumePath(null)).toBeNull();
    expect(buildOAuthResumePath(undefined)).toBeNull();
  });
});

describe("isOAuthResumePath", () => {
  it("recognises only resume paths built by this module", () => {
    expect(isOAuthResumePath("/api/auth/oauth2/authorize?client_id=a")).toBe(true);
    expect(isOAuthResumePath("/device")).toBe(false);
    expect(isOAuthResumePath("/api/auth/oauth2/token?x=1")).toBe(false);
    expect(isOAuthResumePath(null)).toBe(false);
  });
});

describe("sanitizeChallengeNext", () => {
  const invite = "/invite/01a149f7-ce26-70e2-997b-806e9f48d9de";
  it("keeps the continuations a social sign-in can carry into the two-factor challenge", () => {
    expect(sanitizeChallengeNext(invite)).toBe(invite);
    expect(sanitizeChallengeNext("/device?code=ABCD-1234")).toBe("/device?code=ABCD-1234");
    expect(sanitizeChallengeNext("/api/auth/oauth2/authorize?response_type=code&client_id=a&sig=s&exp=1")).toBe(
      "/api/auth/oauth2/authorize?response_type=code&client_id=a&sig=s&exp=1",
    );
  });
  it("rejects anything else", () => {
    expect(sanitizeChallengeNext("https://evil.example/")).toBeNull();
    expect(sanitizeChallengeNext("//evil.example")).toBeNull();
    expect(sanitizeChallengeNext("/invite/not-a-uuid")).toBeNull();
    expect(sanitizeChallengeNext("/api/auth/oauth2/token?x=1")).toBeNull();
    expect(sanitizeChallengeNext(`/api/auth/oauth2/authorize?${"x".repeat(5000)}`)).toBeNull();
    expect(sanitizeChallengeNext("/api/auth/oauth2/authorize?a=1\nb")).toBeNull();
    expect(sanitizeChallengeNext(null)).toBeNull();
  });
});

describe("signUpNextPath", () => {
  it.each([
    "/monitors", "/tests", "/runs", "/create", "/copilot", "/services", "/status-pages", "/notifications", "/variables", "/requirements",
    ...["jobs", "runs", "services", "status-pages", "on-call/schedules"].map((page) => `/${page}/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c`),
  ])("returns to %s after a session ended, but not after a sign-up", (path) => {
    expect(sanitizeNextPath(path)).toBe(path);
    expect(signUpNextPath(path)).toBeNull();
    for (const bad of [`${path}//evil.example`, `${path}?next=x`, `${path}@evil.example`, `/${path}`]) expect(sanitizeNextPath(bad)).toBeNull();
  });

  it("continues anywhere but a page of an existing workspace", () => {
    expect(signUpNextPath("/device?code=AB")).toBe("/device?code=AB");
    expect(signUpNextPath("/monitors/create?type=website")).toBe("/monitors/create?type=website");
    expect(signUpNextPath("/incidents")).toBeNull();
    for (const page of ["/switch-organization?org=", "/notification-run/", "/report/run/", "/notification-monitor/", "/report/monitor/"]) {
      expect(signUpNextPath(`${page}01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c`)).toBeNull();
    }
    expect(signUpNextPath("/monitors/01a1cc16-a6e5-7685-aaf1-5a7a3f714c3c")).toBeNull();
  });
});
