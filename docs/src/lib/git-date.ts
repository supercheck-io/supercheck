import { execFileSync } from "node:child_process";

/**
 * Date of the last commit touching any of `paths` (relative to the working directory). Undefined when git has no
 * answer or the clone is shallow, where every file would report the same commit: no <lastmod> beats a fake one.
 */
export function gitLastModified(...paths: string[]): Date | undefined {
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (git("rev-parse", "--is-shallow-repository") === "true") return undefined;
    const iso = git("--literal-pathspecs", "log", "-1", "--format=%cI", "--", ...paths);
    return iso ? new Date(iso) : undefined;
  } catch {
    return undefined;
  }
}
