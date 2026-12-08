// Writes an 800px-wide copy next to each site screenshot, so phones get a smaller file through
// src/lib/image-loader.ts. Runs before dev and build; the copies are gitignored.
import { readdirSync } from "node:fs";
import sharp from "sharp";

const sources = [
  ...readdirSync("public/screenshots/site")
    .filter((f) => f.endsWith(".webp") && !f.endsWith("-800w.webp"))
    .map((f) => `public/screenshots/site/${f}`),
  "public/supercheck-screenshot.webp",
];

await Promise.all(
  sources.map((src) => sharp(src).resize({ width: 800 }).webp({ quality: 80 }).toFile(src.replace(/\.webp$/, "-800w.webp"))),
);
console.log(`screenshot-variants: ${sources.length} written`);
