import type { Metadata } from 'next';
import { source } from '../../../lib/source';
import { OG_IMAGE } from '../../../lib/assets';
import { SITE_URL, breadcrumbJsonLd, fitDescription, fitTitle } from '../../../lib/page-metadata';
import { JsonLd } from '../../../components/json-ld';
import { getMDXComponents } from '../../../mdx-components';
import { notFound } from 'next/navigation';
import { DocsRedirect } from '../../../components/docs-redirect';
import { createRelativeLink } from 'fumadocs-ui/mdx';
import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
} from 'fumadocs-ui/page';
import { GitHubIcon } from '../../../lib/layout.shared';
import Link from 'next/link';

export const revalidate = false;

function isDocsEntry(slug: string[] | undefined) {
  const path = slug?.join('/') ?? '';
  return path === '' || path === 'app' || path === 'app/quickstart';
}

export default async function Page(props: PageProps<'/docs/[[...slug]]'>) {
  const params = await props.params;
  if (isDocsEntry(params.slug)) {
    return <DocsRedirect />;
  }
  const page = source.getPage(params.slug);
  if (!page) notFound();

  // Fumadocs keeps the canonical source path, including folder index files.
  // URL slugs are not sufficient here because `app/deployment/index.mdx` and
  // `app/deployment.mdx` would both resolve to `/docs/app/deployment`.
  const filePath = page.path;

  const MDX = page.data.body;
  const isFullWidth = page.data.full === true;
  const { name, description } = searchSnippet(page);
  const structuredData = (
    <>
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'TechArticle',
          headline: name,
          description,
          url: `${SITE_URL}${page.url}`,
          image: [`${SITE_URL}/og.png`],
          publisher: { '@type': 'Organization', name: 'Supercheck', url: SITE_URL, logo: `${SITE_URL}/supercheck-logo.png` },
        }}
      />
      <JsonLd
        data={breadcrumbJsonLd([
          { name: 'Docs', path: '/docs/app/welcome' },
          { name, path: page.url },
        ])}
      />
    </>
  );

  if (isFullWidth) {
    return (
      <DocsPage full>
        {structuredData}
        <DocsTitle>{page.data.title}</DocsTitle>
        <DocsDescription>{page.data.description}</DocsDescription>
        <DocsBody>
          <MDX
            components={getMDXComponents({
              a: createRelativeLink(source, page),
            })}
          />
        </DocsBody>
      </DocsPage>
    );
  }

  return (
    <DocsPage
      toc={page.data.toc}
      tableOfContent={{
        style: 'clerk',
      }}
    >
      {structuredData}
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription className="flex items-center justify-between gap-4">
        <span>{page.data.description}</span>
        <Link
          href={`https://github.com/supercheck-io/supercheck/blob/main/docs/content/docs/${filePath}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 text-sm text-fd-muted-foreground hover:text-fd-foreground transition-colors border rounded-md px-3 py-1.5 shrink-0 hover:bg-fd-accent"
        >
          <GitHubIcon />
          Edit
        </Link>
      </DocsDescription>
      <DocsBody>
        <MDX
          components={getMDXComponents({
            a: createRelativeLink(source, page),
          })}
        />
      </DocsBody>
    </DocsPage>
  );
}

export async function generateStaticParams() {
  const params = await source.generateParams();
  // Redirect-only routes (`/docs`, `/docs/app`, `/docs/app/quickstart`) have no
  // content page, but `output: 'export'` still needs their params to emit the
  // navigation fallback. If a real page is added at one of these slugs, remove the
  // matching entry here.
  return [
    { slug: [] },
    { slug: ['app'] },
    { slug: ['app', 'quickstart'] },
    ...params,
  ];
}

export async function generateMetadata(
  props: PageProps<'/docs/[[...slug]]'>,
): Promise<Metadata> {
  const params = await props.params;
  if (isDocsEntry(params.slug)) {
    // These paths only redirect to the welcome page, so keep them out of the index.
    return {
      title: { absolute: 'Supercheck Docs' },
      robots: { index: false, follow: true },
    };
  }
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const { name, description } = searchSnippet(page);
  const title = fitTitle(name, ['Supercheck Docs', 'Supercheck']);
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: page.url },
    openGraph: { title, description, url: page.url, siteName: 'Supercheck', type: 'article', images: [OG_IMAGE] },
    twitter: { card: 'summary_large_image', title, description, images: [OG_IMAGE] },
  };
}

type DocsPageEntry = NonNullable<ReturnType<typeof source.getPage>>;
type OpenApiFrontmatter = { method?: string; structuredData?: { contents?: { content?: string }[] } };

let titleCounts: Map<string, number> | undefined;

/**
 * Search title and description for a page. Generated API reference pages have no
 * description, so one is built from the operation's own text, and operations that
 * share a summary (one endpoint, several methods) get the method in the title.
 */
function searchSnippet(page: DocsPageEntry): { name: string; description: string | undefined } {
  const api = page.data._openapi as OpenApiFrontmatter | undefined;
  if (!api) return { name: page.data.title, description: page.data.description };
  titleCounts ??= source.getPages().reduce((m, p) => m.set(p.data.title, (m.get(p.data.title) ?? 0) + 1), new Map<string, number>());
  const method = api.method?.toUpperCase();
  const name = method && (titleCounts.get(page.data.title) ?? 0) > 1 ? `${page.data.title} (${method})` : page.data.title;
  const detail = api.structuredData?.contents?.[0]?.content ?? 'Parameters, request body, responses and errors.';
  return { name, description: page.data.description ?? fitDescription(`Supercheck REST API: ${name}. ${detail.replace(/[`*]/g, '')}`) };
}
