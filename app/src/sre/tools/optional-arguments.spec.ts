/** @jest-environment node */
import { withOptionalArguments } from "./optional-arguments";

describe("withOptionalArguments", () => {
  it("marks every tool non-strict and keeps the rest of it", () => {
    const execute = jest.fn();
    const tools = withOptionalArguments({ a: { description: "A", inputSchema: {}, execute }, b: { description: "B", inputSchema: {}, strict: true } } as never) as Record<string, { strict?: boolean; description: string; execute?: unknown }>;
    expect(tools.a).toEqual(expect.objectContaining({ strict: false, description: "A", execute }));
    expect(tools.b.strict).toBe(false);
  });
});
