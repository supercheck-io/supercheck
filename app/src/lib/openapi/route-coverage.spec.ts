/** @jest-environment node */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { UNDOCUMENTED_ROUTES } from "./undocumented-routes";

const APP_DIR = join(process.cwd(), "src/app");
const METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"];

const spec = JSON.parse(
  readFileSync(join(process.cwd(), "public/openapi.json"), "utf8"),
);

/** Parameter names may differ between the folder and the spec: `/a/{id}` and `/a/{jobId}` are one route. */
const key = (path: string) => path.replace(/\{[^}]+\}/g, "{}");

/** `(group)/api/jobs/[id]/route.ts` becomes `/api/jobs/{id}`. */
function routePath(file: string): string {
  const folders = relative(APP_DIR, file).split(sep).slice(0, -1);
  return `/${folders
    .filter((folder) => !/^\(.*\)$/.test(folder))
    .map((folder) => folder.replace(/^\[{1,2}(?:\.{3})?([^\]]+)\]{1,2}$/, "{$1}"))
    .join("/")}`;
}

/** Methods a route file exports, in any form: function, const, destructured const or `export { x as GET }`. */
function exportedMethods(source: string): string[] {
  const names = new Set<string>();
  for (const [, name] of source.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+(\w+)/gm)) names.add(name);
  for (const [, list] of source.matchAll(/^export\s+(?:const\s*)?\{([^}]*)\}/gm)) {
    for (const item of list.split(",")) names.add(item.trim().split(/\s+as\s+|\s*:\s*/).pop() ?? "");
  }
  return METHODS.filter((method) => names.has(method));
}

const routeFiles = readdirSync(APP_DIR, { recursive: true, encoding: "utf8" })
  .filter((file) => /(^|[\\/])route\.tsx?$/.test(file))
  .map((file) => join(APP_DIR, file));

const operations = new Map<string, string>();
for (const file of routeFiles) {
  const path = routePath(file);
  const methods = exportedMethods(readFileSync(file, "utf8"));
  if (methods.length === 0) throw new Error(`No exported HTTP method found in ${relative(APP_DIR, file)}`);
  for (const method of methods) operations.set(`${method} ${key(path)}`, `${method} ${path}`);
}

const documented = new Map<string, string>();
for (const [path, item] of Object.entries<Record<string, unknown>>(spec.paths)) {
  for (const method of METHODS) {
    if (item[method.toLowerCase()]) documented.set(`${method} ${key(path)}`, `${method} ${path}`);
  }
}

const excluded = new Map<string, string>();
const unknownExclusions: string[] = [];
for (const entry of UNDOCUMENTED_ROUTES.flatMap((group) => group.routes)) {
  const { path, methods } = typeof entry === "string" ? { path: entry, methods: METHODS } : entry;
  const found = methods.filter((method) => operations.has(`${method} ${key(path)}`));
  if (typeof entry === "string" ? found.length === 0 : found.length !== methods.length) unknownExclusions.push(path);
  for (const method of found) excluded.set(`${method} ${key(path)}`, `${method} ${path}`);
}

describe("API routes and the OpenAPI document", () => {
  it("reads every way a route file exports its methods", () => {
    expect(exportedMethods("export async function GET() {}\nexport const POST = handler;")).toEqual(["GET", "POST"]);
    expect(exportedMethods("export const { GET, POST } = toNextJsHandler(auth);")).toEqual(["GET", "POST"]);
    expect(exportedMethods("export { handle as GET, handle as DELETE };")).toEqual(["GET", "DELETE"]);
    expect(exportedMethods('export const dynamic = "force-dynamic";')).toEqual([]);
    expect(routePath(join(APP_DIR, "(main)/api/files/[...path]/[id]/route.ts"))).toBe("/api/files/{path}/{id}");
  });

  it("documents every route in docs/openapi.json, or lists it in undocumented-routes.ts", () => {
    const missing = [...operations].filter(([id]) => !documented.has(id) && !excluded.has(id)).map(([, name]) => name);
    expect(missing).toEqual([]);
  });

  it("documents only routes that exist", () => {
    expect([...documented].filter(([id]) => !operations.has(id)).map(([, name]) => name)).toEqual([]);
  });

  it("excludes only routes that exist and are not documented", () => {
    expect(unknownExclusions).toEqual([]);
    expect([...excluded].filter(([id]) => documented.has(id)).map(([, name]) => name)).toEqual([]);
  });
});
