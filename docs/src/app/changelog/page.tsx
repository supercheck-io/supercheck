import { Markdown } from "fumadocs-core/content/md";
import { remarkGfm, remarkHeading } from "fumadocs-core/mdx-plugins";
import { Check, ChevronDown, Minus, Plus, RefreshCw, ShieldCheck, TriangleAlert, type LucideIcon } from "lucide-react";
import { SiteHeader } from "../../components/site-header";
import { SiteFooter } from "../../components/site-footer";
import { changelogReleases, readReleasedChangelog, type ChangelogSection } from "../../lib/changelog";
import { formatDate } from "../../lib/format";
import { pageMetadata } from "../../lib/page-metadata";
import { GITHUB_URL } from "../../lib/site-nav";
import { getMDXComponents } from "../../mdx-components";

const title = "Changelog | Supercheck";
const description =
  "What changed in each Supercheck release, with upgrade notes for self-hosted installations.";

export const metadata = pageMetadata({ title, description, path: "/changelog" });

const UPGRADE_NOTES = "Upgrade notes";
/** Releases after this many start with their changes folded; upgrade notes always show. */
const OPEN_RELEASES = 2;
const SECTION_ICON: Record<string, LucideIcon> = {
  Added: Plus,
  Changed: RefreshCw,
  Fixed: Check,
  Removed: Minus,
  Security: ShieldCheck,
};
const chipClass =
  "inline-flex items-center gap-1.5 rounded-full border border-fd-border bg-fd-secondary px-2.5 py-0.5 text-xs font-medium text-fd-secondary-foreground";

function Md({ children }: { children: string }) {
  return (
    <Markdown remarkPlugins={[remarkGfm, remarkHeading]} components={getMDXComponents()}>
      {children}
    </Markdown>
  );
}

function Sections({ sections }: { sections: ChangelogSection[] }) {
  return (
    <div className="space-y-6">
      {sections.map((section) => {
        const Icon = SECTION_ICON[section.title];
        return (
          <div key={section.title}>
            <h3 id={section.anchor} className="flex scroll-mt-24 items-center gap-2 text-base font-semibold">
              {Icon && <Icon className="size-4 text-fd-muted-foreground" aria-hidden="true" />}
              {section.title}
            </h3>
            <div className="prose prose-sm mt-2 max-w-none">
              <Md>{section.markdown}</Md>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export default function ChangelogPage() {
  const releases = changelogReleases(readReleasedChangelog());

  return (
    <div className="min-h-screen w-full overflow-x-clip bg-fd-background text-fd-foreground">
      <SiteHeader />
      <main className="mx-auto max-w-6xl px-4 pt-16 pb-24 sm:px-6 md:pt-24">
        <header className="max-w-3xl">
          <h1 className="text-balance text-4xl font-semibold tracking-tight sm:text-5xl">Changelog</h1>
          <p className="mt-5 text-pretty text-lg leading-relaxed text-fd-muted-foreground">
            Notable changes to the Supercheck app and worker, with upgrade notes for self-hosted installations. The CLI
            has its own{" "}
            <a href={`${GITHUB_URL}/blob/main/cli/CHANGELOG.md`} className="text-fd-primary hover:underline">
              changelog
            </a>
            , and every release is also on{" "}
            <a href={`${GITHUB_URL}/releases`} className="text-fd-primary hover:underline">
              GitHub
            </a>
            .
          </p>
        </header>

        <div className="mt-12 grid gap-12 lg:grid-cols-[minmax(0,1fr)_14rem]">
          <div className="min-w-0 max-w-3xl space-y-6">
            {releases.map((release, i) => {
              const upgrade = release.sections.find((s) => s.title === UPGRADE_NOTES);
              const changes = release.sections.filter((s) => s !== upgrade);
              const total = changes.reduce((sum, s) => sum + s.count, 0);
              return (
                <section
                  key={release.version}
                  id={release.anchor}
                  aria-labelledby={`${release.anchor}-heading`}
                  className="scroll-mt-24 rounded-xl border border-fd-border bg-fd-background p-5 sm:p-8"
                >
                  <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <h2 id={`${release.anchor}-heading`} className="text-2xl font-semibold tracking-tight">
                      {release.version}
                    </h2>
                    {i === 0 && <span className={chipClass}>Latest</span>}
                    {release.date && (
                      <time dateTime={release.date} className="text-sm text-fd-muted-foreground sm:ml-auto">
                        {formatDate(new Date(release.date))}
                      </time>
                    )}
                  </header>

                  {release.intro && (
                    <div className="prose mt-4 max-w-none text-fd-muted-foreground">
                      <Md>{release.intro}</Md>
                    </div>
                  )}

                  {changes.length > 0 && (
                    <ul className="mt-4 flex flex-wrap gap-2" aria-label="Changes in this release">
                      {changes.map((s) => {
                        const Icon = SECTION_ICON[s.title];
                        return (
                          <li key={s.title} className={chipClass}>
                            {Icon && <Icon className="size-3" aria-hidden="true" />}
                            {s.count} {s.title.toLowerCase()}
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  {upgrade && (
                    <div role="note" className="mt-6 rounded-lg border border-warning/40 bg-warning/10 p-4 sm:p-5">
                      <h3 id={upgrade.anchor} className="flex scroll-mt-24 items-center gap-2 text-base font-semibold">
                        <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
                        Upgrade notes (self-hosted)
                      </h3>
                      <div className="prose prose-sm mt-2 max-w-none">
                        <Md>{upgrade.markdown}</Md>
                      </div>
                    </div>
                  )}

                  {changes.length > 0 &&
                    (i < OPEN_RELEASES ? (
                      <div className="mt-6 border-t border-fd-border pt-6">
                        <Sections sections={changes} />
                      </div>
                    ) : (
                      <details className="group mt-6 border-t border-fd-border pt-4">
                        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md text-sm font-medium text-fd-muted-foreground hover:text-fd-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-primary [&::-webkit-details-marker]:hidden">
                          <ChevronDown
                            className="size-4 transition-transform group-open:rotate-180 motion-reduce:transition-none"
                            aria-hidden="true"
                          />
                          <span className="group-open:hidden">{total ? `Show all ${total} changes` : "Show changes"}</span>
                          <span className="hidden group-open:inline">Hide changes</span>
                        </summary>
                        <div className="mt-6">
                          <Sections sections={changes} />
                        </div>
                      </details>
                    ))}
                </section>
              );
            })}
          </div>
          <nav aria-labelledby="versions-heading" className="hidden lg:block">
            <div className="sticky top-24">
              <h2 id="versions-heading" className="text-sm font-semibold">Releases</h2>
              <ul className="mt-3 space-y-2 border-l border-fd-border text-sm">
                {releases.map(({ version, date, anchor }) => (
                  <li key={version}>
                    <a
                      href={`#${anchor}`}
                      className="-ml-px flex justify-between gap-3 border-l border-transparent pl-3 text-fd-muted-foreground hover:border-fd-foreground hover:text-fd-foreground"
                    >
                      <span>{version}</span>
                      {date && <span className="tabular-nums">{date}</span>}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          </nav>
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
