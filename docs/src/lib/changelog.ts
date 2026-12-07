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
    // Drop link reference definitions (`[1.6.0]: https://...`), which would otherwise land in the last release's section.
    .replace(/^\[[^\]]+\]:\s+\S+\s*$/gm, "")
    .replace(/\]\((?!https?:|#|mailto:|\/)([^)]+)\)/g, `](${GITHUB_URL}/blob/main/$1)`);
}

export type ChangelogSection = { title: string; anchor: string; markdown: string; count: number };
export type ChangelogRelease = {
  version: string;
  date?: string;
  /** Same id remarkHeading gave the old `## version - date` heading, so existing links keep working. */
  anchor: string;
  intro: string;
  sections: ChangelogSection[];
};

const anchorFor = (heading: string) => heading.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-");

/** Released changelog split into releases and their `###` sections, newest first. */
export function changelogReleases(released: string): ChangelogRelease[] {
  // Section ids repeat per release; number them in page order (added, added-1, ...) as remark's slugger did, so old links still land.
  const seen = new Map<string, number>();
  const sectionAnchor = (title: string) => {
    const base = anchorFor(title);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n ? `${base}-${n}` : base;
  };
  return released
    .split(/^(?=## )/m)
    .flatMap((chunk) => {
      const [heading, ...rest] = chunk.split("\n");
      const match = heading.match(/^## (\S+)(?: - (\d{4}-\d{2}-\d{2}))?/);
      if (!match) return [];
      const [, version, date] = match;
      const [intro, ...parts] = rest.join("\n").split(/^### /m);
      return [{
        version,
        date,
        anchor: anchorFor(heading.slice(3).trim()),
        intro: intro.trim(),
        sections: parts.map((part) => {
          const [title, ...body] = part.split("\n");
          const markdown = body.join("\n").trim();
          return { title: title.trim(), anchor: sectionAnchor(title.trim()), markdown, count: (markdown.match(/^- /gm) ?? []).length };
        }),
      }];
    });
}

export function readReleasedChangelog(): string {
  // The docs build runs from docs/; CHANGELOG.md is at the repository root.
  return releasedChangelog(readFileSync(join(process.cwd(), "..", "CHANGELOG.md"), "utf8"));
}
