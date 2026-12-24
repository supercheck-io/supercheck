import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import ts from "typescript";

const SRC = join(__dirname, "..");
const NAMED = /\b(aria-label|aria-labelledby|title)=|sr-only|\{\.\.\./;

/** True when a button holds nothing but icons: self-closing elements, alone or picked by a condition. */
function holdsOnlyIcons(children: readonly ts.Node[]): boolean {
  const isIcon = (node: ts.Node): boolean => {
    if (ts.isJsxSelfClosingElement(node)) return true;
    if (ts.isParenthesizedExpression(node)) return isIcon(node.expression);
    if (ts.isConditionalExpression(node)) return isIcon(node.whenTrue) && isIcon(node.whenFalse);
    return ts.isJsxExpression(node) && !!node.expression && isIcon(node.expression);
  };
  const shown = children.filter((child) => !(ts.isJsxText(child) && !child.text.trim()));
  return shown.length > 0 && shown.every(isIcon);
}

function unnamedIconButtons(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(join(SRC, file), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) && /^button$/i.test(node.openingElement.tagName.getText()) && holdsOnlyIcons(node.children) && !NAMED.test(node.getText())) {
      found.push(`${file.split(sep).join("/")}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

it("gives every icon-only button a name for screen readers", () => {
  const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith(".tsx") && !f.endsWith(".spec.tsx"));
  expect(files.flatMap(unnamedIconButtons)).toEqual([]);
});
