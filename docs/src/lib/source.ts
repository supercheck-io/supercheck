import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { blog as blogPosts, docs } from '../../.source';
import { createMDXSource } from 'fumadocs-mdx/runtime/next';
import { type InferPageType, loader } from 'fumadocs-core/source';
import { createElement, type ComponentType } from 'react';
import { openapiPlugin } from 'fumadocs-openapi/server';
import * as icons from 'lucide-react';
import { K6Mark, PlaywrightMark } from '../components/landing/tool-logos';

// See https://fumadocs.dev/docs/headless/source-api for more info
export const source = loader({
  baseUrl: '/docs',
  source: docs.toFumadocsSource(),
  plugins: [openapiPlugin()],
  icon(icon) {
    if (!icon) return;
    // Brand marks the app shows for these types, so sidebar icons match it.
    if (icon === 'PlaywrightMark') return createElement(PlaywrightMark, { className: 'size-4' });
    if (icon === 'K6Mark') return createElement(K6Mark, { className: 'size-4' });
    if (icon in icons) {
      const IconComponent = icons[icon as keyof typeof icons] as ComponentType;
      return createElement(IconComponent);
    }
  },
});

export async function getLLMText(page: InferPageType<typeof source>) {
  const processed = await page.data.getText('processed');

  return `# ${page.data.title} (${page.url})

${processed}`;
}

export const blog = loader({
  baseUrl: '/blog',
  source: createMDXSource(blogPosts),
});

/** Posts newest first. */
export function getBlogPosts() {
  return blog.getPages().sort((a, b) => b.data.date.getTime() - a.data.date.getTime());
}

/** Card data for a post, with reading time from the MDX source at about 220 words a minute. */
export function postSummary(post: ReturnType<typeof blog.getPages>[number]) {
  // Body only: front matter is not read.
  const text = readFileSync(join(process.cwd(), 'content/blog', `${post.slugs[0]}.mdx`), 'utf8').replace(/^---[\s\S]*?---/, '');
  return {
    url: post.url,
    title: post.data.title,
    description: post.data.description,
    date: post.data.date,
    tags: post.data.tags,
    area: post.data.area,
    icon: post.data.icon,
    minutes: Math.max(1, Math.round(text.split(/\s+/).length / 220)),
  };
}
