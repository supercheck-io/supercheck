import vm from "node:vm";
import { boundedRegexTest, createRunPatternBudget, diagnosticQueryPatternDeadline, isOverBroadPattern, PatternBudgetError, renderDiagnosticQueryTemplate, validateDiagnosticQueryParameterSchema, validateTemplateFreeTextPositions, validateTemplatePlaceholderCoverage } from "./diagnostic-query";

const definition = {
  id: "018f0000-0000-7000-8000-000000000001",
  queryType: "promql" as const,
  template: "sum(rate(http_requests_total{service=\"$service\"}[5m])) by (route)",
  parameterSchema: { service: "string" },
  allowlist: { service: ["checkout"] },
  maxRows: 10,
  maxBytes: 256_000,
  maxSeconds: 10,
};

describe("diagnostic-query", () => {
  it("renders allowlisted parameters", () => {
    const rendered = renderDiagnosticQueryTemplate(definition, { service: "checkout" });

    expect(rendered.query).toContain('service="checkout"');
    expect(rendered.effectiveLimits.maxRows).toBe(10);
  });

  it("clamps a saved query that predates the limits to the agent's effective limits", () => {
    const rendered = renderDiagnosticQueryTemplate(
      { ...definition, maxRows: 1000, maxBytes: 5 * 1024 * 1024, maxSeconds: 30 },
      { service: "checkout" },
    );
    expect(rendered.effectiveLimits).toEqual({ maxRows: 10, maxBytes: 256_000, maxSeconds: 15 });
  });

  it("rejects parameters outside the allowlist", () => {
    expect(() => renderDiagnosticQueryTemplate(definition, { service: "payments" })).toThrow("not allowlisted");
  });

  it("rejects unexpected parameters", () => {
    expect(() => renderDiagnosticQueryTemplate(definition, { service: "checkout", secret: "x" })).toThrow("Unexpected diagnostic query parameter");
  });

  it("rejects a stored query type that is no longer supported (fails closed)", () => {
    expect(() =>
      renderDiagnosticQueryTemplate(
        { ...definition, queryType: "sql" as never, template: "select 1 where x = $id", parameterSchema: { id: "number" }, allowlist: { id: ["1"] } },
        { id: 1 }
      )
    ).toThrow('Unsupported diagnostic query type "sql"');
  });


  it("validates template placeholder coverage against allowlist", () => {
    expect(() => validateTemplatePlaceholderCoverage('sum(rate(http_requests_total{service="$service"}[5m]))', { service: ["checkout"] })).not.toThrow();
  });

  it("rejects template with placeholder not in allowlist", () => {
    expect(() => validateTemplatePlaceholderCoverage('sum(rate(http_requests_total{service="$service", env="$env"}[5m]))', { service: ["checkout"] })).toThrow("not in the allowlist");
  });

  it("rejects template with no placeholders", () => {
    expect(() => validateTemplatePlaceholderCoverage("sum(rate(http_requests_total[5m]))", { service: ["checkout"] })).toThrow("at least one parameter placeholder");
  });

  it("validates brace-style placeholders", () => {
    expect(() => validateTemplatePlaceholderCoverage("sum(rate({{service}}[5m]))", { service: ["checkout"] })).not.toThrow();
  });

  it("validates object-form parameter schemas", () => {
    expect(() =>
      validateDiagnosticQueryParameterSchema({
        service: { type: "string", enum: ["checkout", "payments"], default: "checkout", maxLength: 50 },
        minutes: { type: "number", min: 1, max: 60, default: 5 },
        window: { type: "duration", default: "5m" },
        since: { type: "date", required: false },
      })
    ).not.toThrow();
  });

  it("rejects unsupported parameter schema keys", () => {
    expect(() => validateDiagnosticQueryParameterSchema({ service: { type: "string", secret: true } })).toThrow("unsupported key");
  });

  it("rejects parameter schema defaults outside enum constraints", () => {
    expect(() => validateDiagnosticQueryParameterSchema({ service: { type: "string", enum: ["checkout"], default: "payments" } })).toThrow("schema enum");
  });

  it("uses schema defaults for missing parameters", () => {
    const rendered = renderDiagnosticQueryTemplate(
      {
        ...definition,
        template: 'sum(rate(http_requests_total{service="$service"}[$window]))',
        parameterSchema: { service: "string", window: { type: "duration", default: "5m" } },
        allowlist: { service: ["checkout"], window: ["5m"] },
      },
      { service: "checkout" }
    );

    expect(rendered.query).toContain("[5m]");
  });

  it("rejects numeric parameters outside schema bounds", () => {
    expect(() =>
      renderDiagnosticQueryTemplate(
        { ...definition, template: "topk($limit, http_requests_total)", parameterSchema: { limit: { type: "number", min: 1, max: 10 } }, allowlist: { limit: [1, 5, 10] } },
        { limit: 50 }
      )
    ).toThrow("at most 10");
  });

  it("rejects invalid duration parameters", () => {
    expect(() =>
      renderDiagnosticQueryTemplate(
        { ...definition, template: "sum(rate(http_requests_total[$window]))", parameterSchema: { window: { type: "duration" } }, allowlist: { window: ["5 minutes"] } },
        { window: "5 minutes" }
      )
    ).toThrow("bounded duration");
  });

  it("rejects invalid date parameters", () => {
    expect(() =>
      renderDiagnosticQueryTemplate(
        { ...definition, queryType: "logql", template: '{service="checkout"} |= "$since"', parameterSchema: { since: { type: "date" } }, allowlist: { since: ["not-a-date"] } },
        { since: "not-a-date" }
      )
    ).toThrow("valid date/time");
  });
});

describe("diagnostic query pattern safety", () => {
  const schemaWith = (pattern: string) => ({
    host: { type: "string", pattern },
  });

  it.each(["(a+)+$", "(a*)*", "(x+x+)+y", "([a-z]+)*"])(
    "rejects nested-quantifier pattern %s",
    (pattern) => {
      expect(() => validateDiagnosticQueryParameterSchema(schemaWith(pattern))).toThrow(
        /too complex|invalid pattern/
      );
    }
  );

  it.each(["([a-z]", "[", "a{2,1}", "(?<n>a)(?<n>b)"])("rejects syntactically invalid pattern %s", (pattern) => {
    expect(() => validateDiagnosticQueryParameterSchema(schemaWith(pattern))).toThrow(/invalid pattern/);
  });

  it("reports a syntax check that times out as too complex, not invalid", () => {
    const spy = jest.spyOn(vm, "runInContext").mockImplementationOnce(() => {
      throw Object.assign(new Error("timed out"), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" });
    });
    try {
      expect(() => validateDiagnosticQueryParameterSchema(schemaWith("^[a-z]+$"))).toThrow(/too complex \(took too long to compile\)/);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["^[a-z0-9-]+$", "^\\d{1,5}$", "^(prod|staging)$", "^[a-z]+(-[a-z]+)?$"])(
    "still accepts ordinary pattern %s",
    (pattern) => {
      expect(() => validateDiagnosticQueryParameterSchema(schemaWith(pattern))).not.toThrow();
    }
  );
});

describe("diagnostic query pattern matching path", () => {
  const withPattern = (pattern: string) => ({
    ...definition,
    parameterSchema: { service: { type: "string", pattern } },
    allowlist: {},
  });

  it("rejects a stored nested-quantifier pattern at match time without hanging", () => {
    const start = Date.now();
    expect(() =>
      renderDiagnosticQueryTemplate(withPattern("(a+)+$"), { service: `${"a".repeat(40)}!` })
    ).toThrow(/too complex/);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("rejects values longer than the pattern input cap", () => {
    expect(() =>
      renderDiagnosticQueryTemplate(withPattern("^[a-z]+$"), { service: "a".repeat(1001) })
    ).toThrow(/too long/);
  });

  it("still matches an ordinary pattern", () => {
    expect(renderDiagnosticQueryTemplate(withPattern("^[a-z]+$"), { service: "checkout" }).query).toContain("checkout");
    expect(() =>
      renderDiagnosticQueryTemplate(withPattern("^[a-z]+$"), { service: "Checkout1" })
    ).toThrow(/required pattern/);
  });
});

describe("diagnostic query free-text and broad-pattern guards", () => {
  const base = { ...definition, allowlist: {}, parameterSchema: { v: "string" } };
  const render = (template: string, schema: Record<string, unknown>, value: string, allowlist = {}) =>
    renderDiagnosticQueryTemplate({ ...base, template, parameterSchema: schema, allowlist }, { v: value });

  it("rejects operators and spaces in an unquoted free-text position at render time", () => {
    expect(() => render("up > $v", { v: "string" }, "1 or vector(1)")).toThrow("unquoted free text");
    expect(() => render("/api/$v", { v: "string" }, "../admin")).toThrow("unquoted free text");
    expect(() => render("/api/$v", { v: "string" }, "a?x=1&y=2")).toThrow("unquoted free text");
  });

  it("checks every occurrence of a parameter, so a quoted first use does not cover a later unquoted one", () => {
    expect(() => render('up{a="$v"} > $v', { v: "string" }, "a b")).toThrow("unquoted free text");
    expect(() => validateTemplateFreeTextPositions('up{a="$v"} > $v', { v: "string" }, {}, "promql")).toThrow();
  });

  it("ignores inherited object keys when looking up a parameter value", () => {
    expect(() => render("up > $constructor", { constructor: "string" }, "x")).toThrow("Missing diagnostic query parameter");
  });

  it("still renders a plain token in an unquoted position (saved definitions keep working)", () => {
    expect(render("/api/$v", { v: "string" }, "checkout-api").query).toBe("/api/checkout-api");
  });

  it("allows spaces and operators inside quotes, but not the quote itself", () => {
    expect(render('{app="$v"}', { v: "string" }, "a b | c").query).toBe('{app="a b | c"}');
    expect(() => render('{app="$v"}', { v: "string" }, 'x"} or vector(1) #')).toThrow("disallowed characters");
  });

  it("never lets a pattern exempt a quoted value from the free-text check", () => {
    const stored = { v: { type: "string", pattern: ".*" } };
    expect(() => render('{app="$v"}', stored, 'x"} or {a="b')).toThrow("disallowed characters");
    expect(render('{app="$v"}', stored, "benign").query).toBe('{app="benign"}');
    // A saved pattern that admits syntax cannot smuggle it past render either.
    const evil = { v: { type: "string", pattern: '^x"\\} or vector\\(1\\) #$' } };
    expect(() => render('{app="$v"}', evil, 'x"} or vector(1) #')).toThrow("disallowed characters");
  });

  it("still applies the strict token rule to an unquoted placeholder that has a pattern", () => {
    const loose = { v: { type: "string", pattern: "^[a-z ]+$" } };
    expect(() => render("up > $v", loose, "a b")).toThrow("unquoted free text");
    expect(render("up > $v", loose, "ab").query).toBe("up > ab");
    expect(render("up > $v", { v: { type: "string", enum: ["a b"] } }, "a b").query).toBe("up > a b");
  });

  it("detects over-broad patterns", () => {
    for (const p of [".*", "^.+$", "^[^x]+$", "a", "^[\\s\\S]*$"]) expect(isOverBroadPattern(p)).toBe(true);
    for (const p of ["^[a-zA-Z0-9_.:-]+$", "^[a-z ]+$"]) expect(isOverBroadPattern(p)).toBe(false);
    for (const p of ['^x"\\} or vector\\(1\\) #$', '^x"\\} or vector\\(1\\) #.*$', "^a#b$", "^a\\\\b$", "^a\\nb$"]) expect(isOverBroadPattern(p)).toBe(true);
  });

  it("rejects over-broad patterns when a definition is saved", () => {
    expect(() => validateDiagnosticQueryParameterSchema({ v: { type: "string", pattern: ".*" } })).toThrow("too broad");
    expect(() => validateDiagnosticQueryParameterSchema({ v: { type: "string", pattern: "^[a-z]+$" } })).not.toThrow();
    expect(() => validateDiagnosticQueryParameterSchema({ v: { type: "string", pattern: '^x"\\} or vector\\(1\\) #$' } })).toThrow("too broad");
  });

  it("rejects unconstrained free text in an unquoted position when a definition is saved", () => {
    expect(() => validateTemplateFreeTextPositions("up > $v", { v: "string" }, {})).toThrow("unquoted position");
    expect(() => validateTemplateFreeTextPositions('{a="$v"}', { v: "string" }, {})).not.toThrow();
    expect(() => validateTemplateFreeTextPositions("up > $v", { v: "number" }, {})).not.toThrow();
    expect(() => validateTemplateFreeTextPositions("up > $v", { v: { type: "string", pattern: "^[a-z]+$" } }, {})).not.toThrow();
    expect(() => validateTemplateFreeTextPositions("up > $v", { v: { type: "string", pattern: "^[a-z ]+$" } }, {})).toThrow("unquoted position");
    expect(() => validateTemplateFreeTextPositions("up > $v", { v: "string" }, { v: ["a", "b"] })).not.toThrow();
  });

  it("every built-in recipe passes the save-time guards", () => {
    const { diagnosticQueryAdapterRecipes } = jest.requireActual("./diagnostic-query-adapters");
    for (const r of diagnosticQueryAdapterRecipes) {
      expect(() => validateDiagnosticQueryParameterSchema(r.parameterSchema)).not.toThrow();
      expect(() => validateTemplateFreeTextPositions(r.template, r.parameterSchema, r.allowlist, r.queryType)).not.toThrow();
    }
  });

  describe("allowParens", () => {
    const sub = "/subscriptions/00000000-0000-0000-0000-000000000000";
    const schema = { resource: { type: "string", pattern: "^/subscriptions/[0-9a-f-]{36}/resourceGroups/[\\w.()-]+/providers/[\\w.]+/[\\w.-]+/[\\w./()-]+$", allowParens: true } };
    const render = (resource: string, queryType: "http_get" | "promql" = "http_get") =>
      renderDiagnosticQueryTemplate({ ...base, queryType, template: "metrics: resource=$resource", parameterSchema: schema, allowlist: {} }, { resource });

    it("renders parentheses in an http_get resource path", () => {
      const id = `${sub}/resourceGroups/rg(prod)/providers/Microsoft.Web/sites/app(1)`;
      expect(render(id).query).toBe(`metrics: resource=${id}`);
    });

    it("still rejects injection, spaces, quotes and traversal", () => {
      for (const bad of [`${sub}/resourceGroups/rg(prod) or 1/providers/Microsoft.Web/sites/a`, `${sub}/resourceGroups/rg"x/providers/Microsoft.Web/sites/a`, `${sub}/resourceGroups/rg/providers/Microsoft.Web/sites/../a`]) {
        expect(() => render(bad)).toThrow();
      }
    });

    it("is ignored outside http_get", () => {
      expect(() => render(`${sub}/resourceGroups/rg(prod)/providers/Microsoft.Web/sites/a`, "promql")).toThrow("unquoted free text");
      const loose = { r: { type: "string", pattern: "^[\\w()]+$", allowParens: true } };
      expect(() => validateTemplateFreeTextPositions("up > $r", loose, {}, "promql")).toThrow("unquoted position");
      expect(() => validateTemplateFreeTextPositions("metrics: up > $r", loose, {}, "http_get")).not.toThrow();
    });

    it("is ignored in logs: (KQL) templates at render and save time", () => {
      const tpl = "logs: AppTraces | where Name == $resource";
      const evil = "false)or(true";
      const loose = { resource: { type: "string", pattern: "^[\\w()]+$", allowParens: true } };
      expect(() => renderDiagnosticQueryTemplate({ ...base, queryType: "http_get", template: tpl, parameterSchema: loose, allowlist: {} }, { resource: evil })).toThrow("unquoted free text");
      expect(() => validateTemplateFreeTextPositions(tpl, loose, {}, "http_get")).toThrow("unquoted position");
    });

    it("requires a pattern", () => {
      expect(() => validateDiagnosticQueryParameterSchema({ r: { type: "string", allowParens: true } })).toThrow("allowParens");
    });
  });

  describe("http_get templates", () => {
    const httpRender = (template: string, value: string) =>
      renderDiagnosticQueryTemplate({ ...base, queryType: "http_get", template }, { v: value });

    it("renders values verbatim, never encoded (adapters encode when they build the request)", () => {
      expect(httpRender("/api/v1/$v/pods", "ns/app").query).toBe("/api/v1/ns/app/pods");
      expect(httpRender('/search?q="$v"', "a b,c=d").query).toBe('/search?q="a b,c=d"');
    });

    it("keeps the strict token rule for unquoted free text and rejects unsafe characters", () => {
      expect(() => httpRender("/api/$v", "a b")).toThrow("unquoted free text");
      expect(() => httpRender("/api/$v", "../admin")).toThrow("unquoted free text");
      for (const bad of ['a"b', "a'b", "a`b", "a\\b", "a{b}", "a\nb", "a\rb"]) {
        expect(() => httpRender("/api/$v", bad)).toThrow("disallowed characters");
      }
    });
  });

  it("skips # comments outside strings for PromQL/LogQL when judging quotes", () => {
    // The apostrophe sits in a comment, so it must not open a string that makes $v look quoted.
    const tpl = "up # don't\n> $v";
    expect(() => validateTemplateFreeTextPositions(tpl, { v: "string" }, {}, "promql")).toThrow("unquoted position");
    expect(() => validateTemplateFreeTextPositions(tpl, { v: "string" }, {}, "logql")).toThrow("unquoted position");
    // Other query types have no # comments, so the apostrophe really does open a string.
    expect(() => validateTemplateFreeTextPositions(tpl, { v: "string" }, {}, "http_get")).not.toThrow();
    // A # inside a string is not a comment.
    expect(() => validateTemplateFreeTextPositions('{a="#x $v"}', { v: "string" }, {}, "promql")).not.toThrow();
    // Render path: a placeholder inside a comment is treated as unquoted.
    expect(() =>
      renderDiagnosticQueryTemplate({ ...base, queryType: "promql", template: 'up # "\n> $v', parameterSchema: { v: "string" } }, { v: "1 or vector(1)" }),
    ).toThrow("unquoted free text");
  });

  it("treats a backslash as literal inside a backtick string", () => {
    // `a\` closes at the second backtick, so $v after it is unquoted; in "..." the backslash would escape.
    expect(() => validateTemplateFreeTextPositions("`a\\` > $v", { v: "string" }, {})).toThrow("unquoted position");
    expect(() => validateTemplateFreeTextPositions('"a\\" > $v', { v: "string" }, {})).not.toThrow();
  });
});

describe("diagnostic query patterns that backtrack", () => {
  // Shapes the nested-quantifier heuristic misses; unbounded, each hangs Node for seconds or more.
  it("matches normally within the time limit", () => {
    expect(boundedRegexTest("^[a-z]+$", "checkout")).toBe(true);
    expect(boundedRegexTest("^[a-z]+$", "Checkout")).toBe(false);
  });

  it("confirms a timed-out canary at the full limit instead of failing on one slow tick", () => {
    const real = vm.runInContext;
    let timedOut = 0;
    const spy = jest.spyOn(vm, "runInContext").mockImplementation(((code: string, context: vm.Context, options?: vm.RunningCodeOptions) => {
      if (options?.timeout === 10 && timedOut++ === 0) throw Object.assign(new Error("timed out"), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" });
      return real(code, context, options);
    }) as typeof vm.runInContext);
    try {
      expect(boundedRegexTest("^[a-z]+$", "a a", 10)).toBe(false);
      expect(timedOut).toBe(1);
      expect(spy).toHaveBeenCalledWith(expect.any(String), expect.anything(), { timeout: 50 });
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses to save a pattern too slow to test", () => {
    const started = Date.now();
    expect(() =>
      validateDiagnosticQueryParameterSchema({ host: { type: "string", pattern: "^((.|.)|(.|.))*Z$" } }),
    ).toThrow("too slow to evaluate");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("stops a saved slow pattern at render time instead of blocking the process", () => {
    const legacy = {
      ...definition,
      template: 'sum(rate(http_requests_total{service="$service"}[5m]))',
      parameterSchema: { service: { type: "string", pattern: "^(a|a)*$" } },
      allowlist: {},
    };
    const started = Date.now();
    expect(() => renderDiagnosticQueryTemplate(legacy, { service: `${"a".repeat(40)}b` })).toThrow("too complex to evaluate");
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("diagnostic query pattern time budget", () => {
  const BUDGET_ERROR = "Diagnostic query patterns took too long to check";
  const spent = () => performance.now() - 1;
  const patterned = { service: { type: "string", pattern: "^[a-z]+$" } };
  // Each call to the monotonic clock advances it by stepMs.
  const steppingClock = (stepMs: number) => {
    let now = 0;
    return jest.spyOn(performance, "now").mockImplementation(() => (now += stepMs));
  };
  const vmCalls = (fn: () => unknown) => {
    const real = vm.runInContext;
    // No timeout: a canary that times out on a busy host retries at the full limit and adds calls.
    const spy = jest.spyOn(vm, "runInContext").mockImplementation(((code: string, context: vm.Context) => real(code, context)) as typeof vm.runInContext);
    try {
      fn();
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  };

  it("fails a save once the shared budget is spent", () => {
    expect(() => validateDiagnosticQueryParameterSchema(patterned, spent())).toThrow(BUDGET_ERROR);
    expect(() => validateTemplateFreeTextPositions("up > $service", patterned, {}, "promql", spent())).toThrow(BUDGET_ERROR);
    // Must not read as "not broad", which would let the save through.
    expect(() => isOverBroadPattern("^[a-z]+$", spent())).toThrow(BUDGET_ERROR);
  });

  it("fails a render once the shared budget is spent", () => {
    expect(() => renderDiagnosticQueryTemplate({ ...definition, parameterSchema: patterned, allowlist: {} }, { service: "checkout" }, spent())).toThrow(BUDGET_ERROR);
  });

  it("fails a render when the budget runs out at the value match, after the syntax check", () => {
    const clock = steppingClock(100);
    try {
      expect(() => renderDiagnosticQueryTemplate({ ...definition, parameterSchema: patterned, allowlist: {} }, { service: "checkout" }, 150)).toThrow(BUDGET_ERROR);
    } finally {
      clock.mockRestore();
    }
  });

  it("counts every check against one budget, so many fast patterns still add up", () => {
    const clock = steppingClock(20);
    try {
      expect(() => validateDiagnosticQueryParameterSchema(patterned, diagnosticQueryPatternDeadline())).not.toThrow();
      const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p${i}`, { type: "string", pattern: "^[a-z]+$" }]));
      expect(() => validateDiagnosticQueryParameterSchema(many, diagnosticQueryPatternDeadline())).toThrow(BUDGET_ERROR);
    } finally {
      clock.mockRestore();
    }
  });

  it("fails the unquoted-position check when the budget runs out between canaries", () => {
    const clock = steppingClock(100);
    try {
      // The syntax check fits; the second token canary does not.
      expect(() => validateTemplateFreeTextPositions("up > $service", patterned, {}, "promql", 250)).toThrow(BUDGET_ERROR);
    } finally {
      clock.mockRestore();
    }
  });

  it("runs the pattern checks once per parameter, however often the template uses it", () => {
    const unquoted = (n: number) => Array.from({ length: n }, () => "up > $service").join(" or ");
    expect(vmCalls(() => validateTemplateFreeTextPositions(unquoted(1), patterned, {}, "promql"))).toBeGreaterThan(0);
    expect(vmCalls(() => validateTemplateFreeTextPositions(unquoted(50), patterned, {}, "promql"))).toBe(
      vmCalls(() => validateTemplateFreeTextPositions(unquoted(1), patterned, {}, "promql")),
    );
    const quoted = (n: number) => Array.from({ length: n }, (_, i) => `up{a${i}="$service"}`).join(" or ");
    const render = (n: number) => renderDiagnosticQueryTemplate({ ...definition, template: quoted(n), parameterSchema: patterned, allowlist: {} }, { service: "checkout" });
    expect(vmCalls(() => render(50))).toBe(vmCalls(() => render(1)));
    expect(render(3).query).toBe('up{a0="checkout"} or up{a1="checkout"} or up{a2="checkout"}');
  });

  it("counts a pattern that fails to evaluate as broad", () => {
    const spy = jest.spyOn(vm, "runInContext").mockImplementationOnce(() => {
      throw new Error("boom");
    });
    try {
      expect(isOverBroadPattern("^[a-z]+$")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("reports a check cut short by the budget as the budget, not as a slow pattern", () => {
    const spy = jest.spyOn(vm, "runInContext").mockImplementationOnce(() => {
      throw Object.assign(new Error("timed out"), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" });
    });
    try {
      expect(() => boundedRegexTest("^[a-z]+$", "checkout", 50, performance.now() + 5)).toThrow(PatternBudgetError);
    } finally {
      spy.mockRestore();
    }
  });

  it("shares one run budget across renders, counting failed renders too", () => {
    const clock = steppingClock(100);
    try {
      const budget = createRunPatternBudget(450);
      const render = () => budget.run((deadline) => renderDiagnosticQueryTemplate({ ...definition, parameterSchema: patterned, allowlist: {} }, { service: "checkout" }, deadline));
      // Each render reads the clock a few times, so the run budget, not the 500 ms per-render cap, runs out.
      expect(render().query).toContain("checkout");
      expect(budget.exhausted).toBe(false);
      expect(render).toThrow(BUDGET_ERROR);
      expect(budget.exhausted).toBe(true);
      expect(render).toThrow(BUDGET_ERROR);
    } finally {
      clock.mockRestore();
    }
  });

  it("caps one render at the per-render budget even when the run has more left", () => {
    const clock = jest.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      expect(createRunPatternBudget(60_000).run((deadline) => deadline)).toBe(1_500);
      expect(createRunPatternBudget(200).run((deadline) => deadline)).toBe(1_200);
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves ordinary schemas and renders within budget", () => {
    expect(() => validateDiagnosticQueryParameterSchema(patterned)).not.toThrow();
    expect(renderDiagnosticQueryTemplate({ ...definition, parameterSchema: patterned, allowlist: {} }, { service: "checkout" }).query).toContain("checkout");
  });
});
