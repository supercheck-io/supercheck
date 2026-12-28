import { withoutMarkdown } from "./plain";

it.each([
  ["**Likely cause:** p95 latency on `checkout-api` rose.", "Likely cause: p95 latency on checkout-api rose."],
  ["## Evidence\n- The *Marketing site* monitor failed\n- No alerts", "Evidence\n- The Marketing site monitor failed\n- No alerts"],
  ["Certificates for *.example.com and *.example.org expired", "Certificates for *.example.com and *.example.org expired"],
  ["The job runs at */5 * * * * and took 5 * 3 s", "The job runs at */5 * * * * and took 5 * 3 s"],
  ["**Rule `**/api/**` in `a*b*`** matched", "Rule **/api/** in a*b* matched"],
  ["Plain text with snake_case_names", "Plain text with snake_case_names"],
])("shows %j as plain text", (markdown, plain) => {
  expect(withoutMarkdown(markdown)).toBe(plain);
});

it("stays fast on text full of unfinished marks", () => {
  const start = performance.now();
  for (const text of ["**a ", "*a ", "`a", "# "]) withoutMarkdown(text.repeat(50_000));
  expect(performance.now() - start).toBeLessThan(1_000);
});
