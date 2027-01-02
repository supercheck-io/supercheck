import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");

it('says "Create job", never "Create New Job", in every button and title', () => {
  const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !/\.spec\.tsx?$/.test(f));
  expect(files.length).toBeGreaterThan(100);
  expect(files.filter((f) => /\bCreate\s+New\b/.test(readFileSync(join(SRC, f), "utf8")))).toEqual([]);
});
