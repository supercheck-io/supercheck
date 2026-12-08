import type { Root } from "mdast";
import { visit, EXIT } from "unist-util-visit";

type JsxImage = { type: "mdxJsxFlowElement" | "mdxJsxTextElement"; name: string | null; attributes: { type: string; name?: string; value?: unknown }[] };

/**
 * The first screenshot on a docs page is usually its largest paint, so it loads eagerly at high
 * priority instead of waiting for lazy loading. Runs after Fumadocs turns markdown images into `<img>`.
 */
export function remarkEagerFirstImage() {
  return (tree: Root) => {
    visit(tree, (node) => {
      const el = node as unknown as JsxImage;
      if ((el.type === "mdxJsxFlowElement" || el.type === "mdxJsxTextElement") && el.name === "img") {
        el.attributes.push({ type: "mdxJsxAttribute", name: "loading", value: "eager" }, { type: "mdxJsxAttribute", name: "fetchPriority", value: "high" });
        return EXIT;
      }
    });
  };
}
