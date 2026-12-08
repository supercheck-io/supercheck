import { recordDeploymentSchema } from "./deployments";

describe("recordDeploymentSchema", () => {
  it.each(["deployedAt", "finishedAt"])("rejects a malformed %s as a validation error instead of throwing", (key) => {
    const result = recordDeploymentSchema.safeParse({ service: "checkout-api", [key]: "notadate" });
    expect(result.success).toBe(false);
    expect(result.error?.flatten().fieldErrors).toHaveProperty(key);
  });

  it("still compares real times", () => {
    const now = Date.now();
    const result = recordDeploymentSchema.safeParse({
      service: "checkout-api",
      deployedAt: new Date(now - 60_000).toISOString(),
      finishedAt: new Date(now - 120_000).toISOString(),
    });
    expect(result.error?.flatten().fieldErrors.finishedAt).toEqual(["Must be after deployedAt"]);
  });
});
