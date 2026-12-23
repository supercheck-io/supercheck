import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

// The marketing site links into the docs by hand; keep those links real.
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const sources = {
  'site-nav.ts': read('../src/lib/site-nav.ts'),
  'solutions.ts': read('../src/lib/solutions.ts'),
  'products.ts': read('../src/lib/products.ts'),
  'home page': read('../src/app/(home)/page.tsx'),
  'pricing page': read('../src/app/pricing/page.tsx'),
  'security page': read('../src/app/security/page.tsx'),
  'product page': read('../src/app/product/[product]/page.tsx'),
  'solutions page': read('../src/app/solutions/[persona]/page.tsx'),
  'site-header.tsx': read('../src/components/site-header.tsx'),
  'site-footer.tsx': read('../src/components/site-footer.tsx'),
  'tools.ts': read('../src/lib/tools.ts'),
  'tools hub': read('../src/app/tools/page.tsx'),
  'tool page': read('../src/app/tools/[tool]/page.tsx'),
  'bot page': read('../src/app/tools/bot/page.tsx'),
  'compare.ts': read('../src/lib/compare.ts'),
  'alternatives.ts': read('../src/lib/alternatives.ts'),
  'compare hub': read('../src/app/compare/page.tsx'),
  'compare page': read('../src/app/compare/[vendor]/page.tsx'),
  'alternatives page': read('../src/app/alternatives/[slug]/page.tsx'),
  'blog index': read('../src/app/blog/page.tsx'),
  'blog post page': read('../src/app/blog/[slug]/page.tsx'),
  'changelog page': read('../src/app/changelog/page.tsx'),
  'support page': read('../src/app/support/page.tsx'),
};
const blogDir = new URL('../content/blog/', import.meta.url);
const blogPosts = readdirSync(blogDir).filter((f) => f.endsWith('.mdx'));
for (const file of blogPosts) sources[`blog/${file}`] = readFileSync(new URL(file, blogDir), 'utf8');
// Site routes outside the docs that marketing pages may link to.
const siteRoutes = new Set(['/', '/pricing', '/privacy', '/security', '/support', '/terms', '/tools', '/tools/bot', '/blog', '/compare', '/alternatives', '/changelog']);

const slug = (heading) =>
  heading.toLowerCase().replace(/[`*]/g, '').replace(/[^a-z0-9 -]/g, '').trim().replace(/\s+/g, '-');

function docFile(path) {
  const base = new URL(`../content/docs/${path.replace(/^\/docs\//, '')}`, import.meta.url);
  return [`${base.pathname}.mdx`, `${base.pathname}/index.mdx`].find(existsSync);
}

test('every docs link on the marketing site points at an existing page and heading', () => {
  for (const [name, source] of Object.entries(sources)) {
    for (const [, prop, md] of source.matchAll(/href(?:: |=)"(\/docs\/[^"]+)"|\]\((\/docs\/[^)\s]+)\)/g)) {
      const href = prop ?? md;
      const [path, anchor] = href.split('#');
      // /docs/api and /docs/cli etc. are folder roots with an index page.
      const file = docFile(path);
      assert.ok(file, `${name}: ${href} has no docs page`);
      if (anchor) {
        const headings = [...readFileSync(file, 'utf8').matchAll(/^#{2,4} (.+)$/gm)].map(([, h]) => slug(h));
        assert.ok(headings.includes(anchor), `${name}: ${href} has no matching heading`);
      }
    }
  }
});

test('every solutions screenshot exists', () => {
  const shots = [...sources['solutions.ts'].matchAll(/shot\("([^"]+)"/g)].map(([, n]) => n);
  assert.ok(shots.length > 0);
  for (const shot of shots) {
    assert.ok(existsSync(new URL(`../public/screenshots/site/${shot}.webp`, import.meta.url)), `missing ${shot}.webp`);
  }
});

test('every solutions page is linked from the site nav', () => {
  const slugs = [...sources['solutions.ts'].matchAll(/slug: "([^"]+)"/g)].map(([, s]) => s);
  assert.equal(slugs.length, 4);
  for (const s of slugs) assert.match(sources['site-nav.ts'], new RegExp(`href: "/solutions/${s}"`));
});

test('every product page is linked from the site nav', () => {
  const paths = [
    ...[...sources['products.ts'].matchAll(/slug: "([^"]+)"/g)].map(([, s]) => `/product/${s}`),
  ];
  assert.equal(paths.length, 4);
  for (const path of paths) {
    assert.match(sources['site-nav.ts'], new RegExp(`href: "${path}"`));
  }
});

test('the sitemap is generated from every page list', () => {
  // The sitemap maps over these lists, so a new product, solution, tool or docs page is listed by itself.
  const sitemap = read('../src/app/sitemap.ts');
  for (const list of ['products.map', 'solutions.map', 'tools.map', 'source.getPages()']) assert.ok(sitemap.includes(list), `sitemap misses ${list}`);
  for (const path of ['"/pricing"', '"/tools"', '"/tools/bot"']) assert.ok(sitemap.includes(path), `${path} missing from sitemap`);
  assert.ok(!existsSync(new URL('../public/sitemap.xml', import.meta.url)), 'a static public/sitemap.xml would shadow the generated one');
});

test('every product screenshot exists', () => {
  for (const [, shot] of sources['products.ts'].matchAll(/shot\("([^"]+)"/g)) {
    assert.ok(existsSync(new URL(`../public/screenshots/site/${shot}.webp`, import.meta.url)), `missing ${shot}.webp`);
  }
});

test('every other internal link on the marketing site points at an existing route', () => {
  const productSlugs = [...sources['products.ts'].matchAll(/slug: "([^"]+)"/g)].map(([, s]) => `/product/${s}`);
  const solutionSlugs = [...sources['solutions.ts'].matchAll(/slug: "([^"]+)"/g)].map(([, s]) => `/solutions/${s}`);
  const toolSlugs = [...sources['tools.ts'].matchAll(/slug: "([^"]+)"/g)].map(([, s]) => `/tools/${s}`);
  const compareSlugs = [...sources['compare.ts'].matchAll(/^    slug: "([^"]+)"/gm)].map(([, s]) => `/compare/${s}`);
  const alternativeSlugs = [...sources['alternatives.ts'].matchAll(/^    slug: "([^"]+)"/gm)].map(([, s]) => `/alternatives/${s}`);
  const postSlugs = blogPosts.map((f) => `/blog/${f.replace(/\.mdx$/, '')}`);
  const routes = new Set([...siteRoutes, ...productSlugs, ...solutionSlugs, ...toolSlugs, ...compareSlugs, ...alternativeSlugs, ...postSlugs]);
  assert.ok(compareSlugs.length > 0 && alternativeSlugs.length > 0, 'compare and alternatives slugs parsed');
  for (const [name, source] of Object.entries(sources)) {
    // href props in code, and markdown links in blog posts.
    for (const [, prop, md] of source.matchAll(/href(?:: |=)"(\/(?!docs\/)[^"]*)"|\]\((\/(?!docs\/)[^)\s]*)\)/g)) {
      const href = prop ?? md;
      assert.ok(routes.has(href.split('#')[0]), `${name}: ${href} is not a site route`);
    }
  }
});

test('every screenshot referenced by the site and docs exists', () => {
  const docs = new URL('../content/docs/', import.meta.url);
  const mdx = readdirSync(docs, { recursive: true }).filter((f) => f.endsWith('.mdx')).map((f) => readFileSync(new URL(f, docs), 'utf8'));
  for (const source of [...Object.values(sources), ...mdx]) {
    for (const [path] of source.matchAll(/\/screenshots\/[\w/-]+\.(?:png|webp)/g)) {
      assert.ok(existsSync(new URL(`../public${path}`, import.meta.url)), `missing ${path}`);
    }
  }
});

test('site screenshots are loaded through the cache-busting version', () => {
  // Public screenshots are cached for 7 days; an unversioned URL keeps serving the old image.
  const ui = read('../src/components/landing/ui.tsx');
  const hero = read('../src/app/(home)/page.tsx');
  assert.match(ui, /src=\{versioned\(src\)\}/);
  assert.match(hero, /src=\{versioned\("\/supercheck-screenshot\.webp"\)\}/);
  for (const [name, source] of Object.entries(sources)) {
    assert.doesNotMatch(source, /["']\/screenshots\/playground-editor\.png["']/, `${name}: use OG_IMAGE`);
  }
});

test('every free tool page, the hub and the bot page are in llms.txt', () => {
  const llms = read('../public/llms.txt');
  const slugs = [...sources['tools.ts'].matchAll(/slug: "([^"]+)"/g)].map(([, s]) => s);
  assert.equal(slugs.length, 8);
  for (const s of slugs) assert.ok(llms.includes(`https://supercheck.io/tools/${s}`), `${s} missing from llms.txt`);
  assert.match(sources['site-nav.ts'], /href: "\/tools"/);
});

test('the sitemap lists both comparison hubs', () => {
  const sitemap = readFileSync(new URL('../src/app/sitemap.ts', import.meta.url), 'utf8');
  for (const hub of ['/compare', '/alternatives']) assert.ok(sitemap.includes(`"${hub}",`), `sitemap is missing ${hub}`);
});

test('the synthetic monitoring guides are linked from the product page, the monitor docs and the README', () => {
  const product = sources['products.ts'].split('slug: "synthetic-monitoring"')[1].split(/\n    slug: "/)[0];
  for (const path of ['/blog/playwright-synthetic-monitoring', '/blog/migrate-from-checkly', '/alternatives/checkly']) {
    assert.ok(product.includes(`href: "${path}"`), `synthetic monitoring product page does not link ${path}`);
  }
  assert.ok(sources['product page'].includes('product.articles.map'), 'the product page renders its articles');
  assert.ok(read('../content/docs/app/monitor.mdx').includes('href="/blog/playwright-synthetic-monitoring"'), 'monitor docs do not link the guide');
  const readme = read('../../README.md');
  for (const slug of ['playwright-synthetic-monitoring', 'migrate-from-checkly']) assert.ok(readme.includes(`https://supercheck.io/blog/${slug}`), `README does not link ${slug}`);
  const guide = sources['blog/playwright-synthetic-monitoring.mdx'];
  for (const path of ['/alternatives/checkly', '/compare/checkly']) assert.ok(guide.includes(`](${path})`), `the guide does not link ${path}`);
});
