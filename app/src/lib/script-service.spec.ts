import { getSampleScript, ScriptType } from "@/lib/script-service";
import { sanitizeTestScript } from "@/lib/test-script";

describe("getSampleScript", () => {
  // The Playground reports unsaved changes when the editor differs from the sanitized copy.
  it.each(Object.values(ScriptType))(
    "returns the %s sample exactly as it is stored",
    (type) => {
      const script = getSampleScript(type);

      expect(script).not.toBe("");
      expect(sanitizeTestScript(script)).toBe(script);
    },
  );
});
