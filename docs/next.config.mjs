import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMDX } from 'fumadocs-mdx/next';

const __dirname = dirname(fileURLToPath(import.meta.url));

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  output: 'export',
  images: {
    // Static export: no optimizer, but screenshots get a smaller copy for phones.
    loader: 'custom',
    loaderFile: './src/lib/image-loader.ts',
  },
  // Include the shared billing catalog from the app package.
  turbopack: {
    root: resolve(__dirname, ".."),
  },
  experimental: {
    // Tree-shake barrel re-exports from these packages
    optimizePackageImports: [
      'lucide-react',
      'fumadocs-ui',
      'fumadocs-core',
    ],
  },
};

export default withMDX(config);
