import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ACTION_ICON } from "./action-icons";

const css = readFileSync(join(__dirname, "../app/globals.css"), "utf8");
const block = (selector: string) => css.slice(css.indexOf(`${selector} {`), css.indexOf("}", css.indexOf(`${selector} {`)));

describe("ACTION_ICON", () => {
  it("covers every action with one text class", () => {
    for (const key of ["edit", "open", "run", "resume", "pause", "copy", "download", "upload", "refresh", "settings", "archive", "delete", "ai"]) {
      expect(ACTION_ICON[key as keyof typeof ACTION_ICON]).toMatch(/^text-[a-z-]+$/);
    }
  });

  it("never uses a status colour", () => {
    for (const value of Object.values(ACTION_ICON)) expect(value).not.toMatch(/success|warning|failure/);
  });

  it.each([...new Set(Object.values(ACTION_ICON).filter((v) => v.startsWith("text-action-")))])(
    "%s has a light value, a dark value and a Tailwind colour",
    (cls) => {
      const token = cls.replace(/^text-/, "");
      expect(block(":root")).toMatch(new RegExp(`--${token}: oklch\\(`));
      expect(block(".dark")).toMatch(new RegExp(`--${token}: oklch\\(`));
      expect(block("@theme inline")).toContain(`--color-${token}: var(--${token});`);
    },
  );
});
