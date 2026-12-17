import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { gitLastModified } from "../src/lib/git-date.ts";

const shallow = execFileSync("git", ["rev-parse", "--is-shallow-repository"], { encoding: "utf8" }).trim() === "true";

test("a tracked file gets its last commit date, not the build time", { skip: shallow && "shallow clone" }, () => {
  const expected = execFileSync("git", ["log", "-1", "--format=%cI", "--", "package.json"], { encoding: "utf8" }).trim();
  assert.equal(gitLastModified("package.json")?.getTime(), new Date(expected).getTime());
});

test("a path git has never seen gets no date", () => {
  assert.equal(gitLastModified("no/such/file.txt"), undefined);
});

test("bracketed route folders are read literally, not as glob patterns", { skip: shallow && "shallow clone" }, () => {
  assert.ok(gitLastModified("src/app/tools/[tool]") instanceof Date);
});

test("every source path the sitemap dates from exists, so a rename can't silently drop <lastmod>", async () => {
  const { readFileSync, existsSync } = await import("node:fs");
  const sitemap = readFileSync(new URL("../src/app/sitemap.ts", import.meta.url), "utf8");
  const paths = [...sitemap.matchAll(/gitLastModified\(((?:[^()]|\([^()]*\))*)\)/g)].flatMap(([, args]) => [...args.matchAll(/"([^"]+)"/g)].map(([, p]) => p));
  assert.ok(paths.length > 15);
  assert.ok(paths.includes("src/app/(home)"), "a path with parentheses is read");
  for (const p of paths) assert.ok(existsSync(new URL(`../${p}`, import.meta.url)), `missing ${p}`);
});
