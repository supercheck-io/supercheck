import { withoutMarkdown } from "./plain";

it.each([
  ["**Likely cause:** p95 latency on `checkout-api` rose.", "Likely cause: p95 latency on checkout-api rose."],
  ["## Evidence\n- The *Marketing site* monitor failed\n- No alerts", "Evidence\n- The Marketing site monitor failed\n- No alerts"],
  ["Certificates for *.example.com and *.example.org expired", "Certificates for *.example.com and *.example.org expired"],
  ["The job runs at */5 * * * * and took 5 * 3 s", "The job runs at */5 * * * * and took 5 * 3 s"],
  ["Plain text with snake_case_names", "Plain text with snake_case_names"],
])("shows %j as plain text", (markdown, plain) => {
  expect(withoutMarkdown(markdown)).toBe(plain);
});
