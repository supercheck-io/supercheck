import { resolveSelectedTests } from "./test-selector";
import type { Test } from "@/components/jobs/schema";

const t = (id: string) => ({ id, name: id, type: "browser" }) as unknown as Test;

describe("resolveSelectedTests", () => {
  it("keeps previously linked tests that the current search does not list", () => {
    const previous = [t("a"), t("b")];
    const available = [t("c")]; // search results only show the new test
    const result = resolveSelectedTests({ a: 1, b: 2, c: 3 }, previous, available);
    expect(result.map((x) => x.id)).toEqual(["a", "b", "c"]);
  });

  it("drops a test the user unticked", () => {
    const result = resolveSelectedTests({ b: 1 }, [t("a"), t("b")], [t("b")]);
    expect(result.map((x) => x.id)).toEqual(["b"]);
  });
});
