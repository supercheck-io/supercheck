// The static export has no image optimizer. Site screenshots have an 800px copy made by
// scripts/screenshot-variants.mjs, so srcset widths up to 828 (a phone at 2x) use it; every
// other image is served as is.
const SCREENSHOT = /^(\/(?:screenshots\/site\/[^?]+|supercheck-screenshot))\.webp(\?.*)?$/;

export function imageLoader({ src, width }: { src: string; width: number }): string {
  const match = SCREENSHOT.exec(src);
  return match && width <= 828 ? `${match[1]}-800w.webp${match[2] ?? ""}` : src;
}

export default imageLoader;
