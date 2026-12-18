/** @jest-environment node */
import { withOptionalArguments } from "./optional-arguments";

describe("withOptionalArguments", () => {
  const original = process.env.AI_PROVIDER;
  afterEach(() => {
    if (original === undefined) delete process.env.AI_PROVIDER;
    else process.env.AI_PROVIDER = original;
  });
  const tools = () => ({ a: { description: "A", inputSchema: {}, execute: jest.fn() }, b: { description: "B", inputSchema: {}, strict: true } }) as never;

  it.each(["openai", " openai ", "azure"])("marks every tool non-strict on %s and keeps the rest of it", (provider) => {
    process.env.AI_PROVIDER = provider;
    const input = tools() as Record<string, { execute?: unknown }>;
    const result = withOptionalArguments(input as never) as Record<string, { strict?: boolean; description: string; execute?: unknown }>;
    expect(result.a).toEqual(expect.objectContaining({ strict: false, description: "A", execute: input.a.execute }));
    expect(result.b.strict).toBe(false);
  });

  it("leaves tools unchanged for other providers", () => {
    process.env.AI_PROVIDER = "anthropic";
    const input = tools();
    expect(withOptionalArguments(input)).toBe(input);
  });
});
