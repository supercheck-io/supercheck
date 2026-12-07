import { Markdown } from "fumadocs-core/content/md";
import { remarkHeading } from "fumadocs-core/mdx-plugins";
import remarkGfm from "remark-gfm";
import { SiteHeader } from "../../components/site-header";
import { SiteFooter } from "../../components/site-footer";
import { changelogVersions, readReleasedChangelog } from "../../lib/changelog";
import { pageMetadata } from "../../lib/page-metadata";
import { GITHUB_URL } from "../../lib/site-nav";
import { getMDXComponents } from "../../mdx-components";

const title = "Changelog | Supercheck";
const description =
  "What changed in each Supercheck release, with upgrade notes for self-hosted installations.";

export const metadata = pageMetadata({ title, description, path: "/changelog" });

export default function ChangelogPage() {
  const released = readReleasedChangelog();
  const versions = changelogVersions(released);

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

        <div className="mt-12 grid gap-12 border-t border-fd-border pt-10 lg:grid-cols-[minmax(0,1fr)_14rem]">
          <article className="prose min-w-0 max-w-3xl">
            <Markdown remarkPlugins={[remarkGfm, remarkHeading]} components={getMDXComponents()}>
              {released}
            </Markdown>
          </article>
          <nav aria-labelledby="versions-heading" className="hidden lg:block">
            <div className="sticky top-24">
              <h2 id="versions-heading" className="text-sm font-semibold">Releases</h2>
              <ul className="mt-3 space-y-2 border-l border-fd-border text-sm">
                {versions.map(({ version, date }) => (
                  <li key={version}>
                    <a
                      href={`#${(date ? `${version} - ${date}` : version).toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-")}`}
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
