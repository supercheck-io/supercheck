/** @jest-environment node */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Ajv 8 (JSON Schema 2020-12, the dialect of OpenAPI 3.1) is only a transitive
// dependency here, so resolve it through the MCP SDK that depends on it.
const sdkRequire = createRequire(
  require.resolve("@modelcontextprotocol/sdk/server/index.js"),
);
const Ajv2020 = sdkRequire("ajv/dist/2020").default;

const spec = JSON.parse(
  readFileSync(join(process.cwd(), "public/openapi.json"), "utf8"),
);

describe("published OpenAPI document", () => {
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  ajv.addSchema(spec, "oas");
  const names = Object.keys(spec.components.schemas);

  it.each(names)("schema %s compiles under JSON Schema 2020-12", (name) => {
    expect(() => ajv.getSchema(`oas#/components/schemas/${name}`)).not.toThrow();
    expect(ajv.getSchema(`oas#/components/schemas/${name}`)).toBeDefined();
  });

  it("accepts null for nullable fields", () => {
    const validate = ajv.getSchema("oas#/components/schemas/TestDetail");
    const props = spec.components.schemas.TestDetail.properties;
    expect(validate).toBeDefined();
    expect(props.updatedAt.type).toEqual(["string", "null"]);
    const coverage = ajv.getSchema("oas#/components/schemas/Requirement/properties/coverage");
    expect(coverage?.(null)).toBe(true);
  });

  it("does not use the OpenAPI 3.0 nullable keyword", () => {
    expect(JSON.stringify(spec)).not.toContain('"nullable"');
  });
});
