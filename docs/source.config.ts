import {
  defineCollections,
  defineConfig,
  defineDocs,
  frontmatterSchema,
  metaSchema,
} from "fumadocs-mdx/config";
import {
  rehypeCodeDefaultOptions,
  remarkSteps,
  remarkMdxMermaid,
} from "fumadocs-core/mdx-plugins";
import { z } from "zod";
import { remarkEagerFirstImage } from "./src/lib/remark-eager-first-image";

// You can customise Zod schemas for frontmatter and `meta.json` here
// see https://fumadocs.dev/docs/mdx/collections
export const docs = defineDocs({
  docs: {
    schema: frontmatterSchema.extend({
      preview: z.string().optional(),
      index: z.boolean().default(false),
    }),
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
  meta: {
    schema: metaSchema.extend({
      description: z.string().optional(),
    }),
  },
});

// Blog posts under /blog. `date` drives ordering, the sitemap and BlogPosting JSON-LD.
export const blog = defineCollections({
  type: "doc",
  dir: "content/blog",
  schema: frontmatterSchema.extend({
    date: z.coerce.date(),
    author: z.string().default("Supercheck team"),
    tags: z.array(z.string()).default([]),
    // Product area colour for the post card and tag chips (see DESIGN.md area colours).
    area: z.enum(["automate", "monitor", "respond", "communicate", "ai"]).default("monitor"),
    // Card icon: "playwright", "k6", or a lucide icon name the app uses for the concept; defaults to the area icon.
    icon: z.string().optional(),
  }),
});

export default defineConfig({
  lastModifiedTime: "git",
  mdxOptions: {
    rehypeCodeOptions: {
      lazy: true,
      langs: ["ts", "js", "jsx", "tsx", "python", "bash", "sql"],
      inline: "tailing-curly-colon",
      themes: {
        light: "catppuccin-latte",
        dark: "catppuccin-mocha",
      },
      transformers: [...(rehypeCodeDefaultOptions.transformers ?? [])],
    },
    remarkCodeTabOptions: {
      parseMdx: true,
    },
    remarkNpmOptions: {
      persist: {
        id: "package-manager",
      },
    },
    remarkPlugins: [remarkSteps, remarkMdxMermaid, remarkEagerFirstImage],
  },
});
