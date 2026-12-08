import assert from "node:assert/strict";
import { test } from "node:test";
import type { Root } from "mdast";
import { remarkEagerFirstImage } from "../src/lib/remark-eager-first-image";

const img = (src: string) => ({ type: "mdxJsxFlowElement", name: "img", attributes: [{ type: "mdxJsxAttribute", name: "src", value: src }], children: [] });

test("marks only the first image eager with high fetch priority", () => {
  const tree = { type: "root", children: [{ type: "paragraph", children: [] }, img("/a.webp"), img("/b.webp")] } as unknown as Root;
  remarkEagerFirstImage()(tree);
  const [, first, second] = tree.children as unknown as ReturnType<typeof img>[];
  assert.deepEqual(first.attributes.slice(1).map((a) => [a.name, a.value]), [["loading", "eager"], ["fetchPriority", "high"]]);
  assert.equal(second.attributes.length, 1);
});
