/** @jest-environment node */
jest.mock("@/utils/db", () => ({ db: {} }));

import { buildTimeoutResponse } from "./report-results-utils";

describe("buildTimeoutResponse details", () => {
  const original = process.env.SELF_HOSTED;
  afterEach(() => {
    if (original === undefined) delete process.env.SELF_HOSTED;
    else process.env.SELF_HOSTED = original;
  });
  const infra = "Unable to verify execution state: connect ECONNREFUSED 10.43.0.1:443 (timeout after 30000ms)";

  it("does not return raw infrastructure text on Cloud", async () => {
    delete process.env.SELF_HOSTED;
    const body = await buildTimeoutResponse("test", infra)!.json();
    expect(JSON.stringify(body)).not.toContain("10.43.0.1");
    expect(body.details).toMatch(/timed out after/i);
  });

  it("returns the stored text when self-hosted", async () => {
    process.env.SELF_HOSTED = "true";
    expect((await buildTimeoutResponse("test", infra)!.json()).details).toBe(infra);
  });
});

// Cloud is the mode these specs assert; a developer's .env may set SELF_HOSTED=true.
const originalSelfHosted = process.env.SELF_HOSTED;
beforeAll(() => {
  process.env.SELF_HOSTED = "false";
});
afterAll(() => {
  if (originalSelfHosted === undefined) delete process.env.SELF_HOSTED;
  else process.env.SELF_HOSTED = originalSelfHosted;
});
