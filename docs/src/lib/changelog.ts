import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GITHUB_URL } from "./site-nav";

/**
 * Released sections of the repository CHANGELOG.md, ready to render on /changelog.
 * Drops the title, intro and `[Unreleased]` section (not shipped yet), and points
 * repository-relative links at GitHub so they work on the site.
 */
export function releasedChangelog(markdown: string): string {
  const start = markdown.search(/^## \[(?!Unreleased\])/m);
  if (start === -1) return "";
  return markdown
    .slice(start)
    .replace(/^## \[Unreleased\][\s\S]*?(?=^## )/m, "")
    // Unbracket version headings: the reference definitions would make them links inside the heading's own anchor.
    .replace(/^## \[([^\]]+)\]/gm, "## $1")
    .replace(/\]\((?!https?:|#|mailto:|\/)([^)]+)\)/g, `](${GITHUB_URL}/blob/main/$1)`);
}

/** Version headings in order, for the page's version list. */
export function changelogVersions(released: string): { version: string; date?: string }[] {
  return [...released.matchAll(/^## (\d[^\s]*)(?: - (\d{4}-\d{2}-\d{2}))?/gm)].map(([, version, date]) => ({ version, date }));
}

export function readReleasedChangelog(): string {
  // The docs build runs from docs/; CHANGELOG.md is at the repository root.
  return releasedChangelog(readFileSync(join(process.cwd(), "..", "CHANGELOG.md"), "utf8"));
}
