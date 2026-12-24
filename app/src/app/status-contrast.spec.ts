import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compile } from "tailwindcss";

type Rgb = [number, number, number];

const css = readFileSync(join(__dirname, "globals.css"), "utf8");
const block = (selector: string) => css.slice(css.indexOf(`\n${selector} {`), css.indexOf("}", css.indexOf(`\n${selector} {`)));
const themes = { light: block(":root"), dark: block(".dark") };
type Theme = keyof typeof themes;

/** The sRGB value (0 to 1, gamma encoded) of an oklch token of a theme. */
function token(name: string, theme: Theme = "light"): Rgb {
  const alias = themes[theme].match(new RegExp(`--${name}: var\\(--([\\w-]+)\\)`));
  if (alias) return token(alias[1], theme);
  const match = themes[theme].match(new RegExp(`--${name}: oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)\\)`));
  if (!match) throw new Error(`--${name} is not an oklch token`);
  const [L, C, h] = match.slice(1).map(Number);
  const a = C * Math.cos((h * Math.PI) / 180);
  const b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  return linear.map((x) => {
    const c = Math.min(1, Math.max(0, x));
    return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
  }) as Rgb;
}

function luminance(rgb: Rgb) {
  const [r, g, b] = rgb.map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

describe("status colours in light mode", () => {
  // Badges such as Published put the text colour on its own 10% tint, which is darker than the card.
  it.each(["success-strong", "warning-strong", "failure-strong"])("--%s reads at 4.5:1 on its own tint over a card", (name) => {
    const text = token(name);
    const card = token("card");
    const tint = text.map((x, i) => x * 0.1 + card[i] * 0.9) as Rgb;
    expect(contrast(text, tint)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("text-destructive", () => {
  /** The token a Tailwind class resolves to, compiled with the real theme. */
  async function tokenOf(className: string) {
    const { build } = await compile(css.replace(/@import .*;/, "@tailwind utilities;").replace(/@plugin .*;/, ""));
    const rule = build([className]).split(`.${className} {`)[1];
    return rule.slice(0, rule.indexOf("}")).match(/var\(--([\w-]+)\)/)![1];
  }

  const over = (tint: Rgb, share: number, surface: Rgb) => tint.map((x, i) => x * share + surface[i] * (1 - share)) as Rgb;

  it.each([
    ["text-destructive", "light"],
    ["text-destructive", "dark"],
    ["text-destructive-foreground", "light"],
    ["text-destructive-foreground", "dark"],
  ] as const)("%s reads at 4.5:1 on every surface in %s mode", async (className, theme) => {
    const text = token(await tokenOf(className), theme);
    for (const surface of ["background", "card", "popover", "accent", "muted"]) {
      expect([surface, contrast(text, token(surface, theme)) >= 4.5]).toEqual([surface, true]);
    }
    // A focused delete item in a menu sits on a red tint (ui/dropdown-menu.tsx).
    const focused = over(token("destructive", theme), theme === "dark" ? 0.4 : 0.1, token("popover", theme));
    expect(contrast(text, focused)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(["light", "dark"] as const)("marks an invalid field with a border of 3:1 in %s mode", async (theme) => {
    const border = token(await tokenOf("border-destructive"), theme);
    for (const surface of ["background", "card"]) expect(contrast(border, token(surface, theme))).toBeGreaterThanOrEqual(3);
  });

  it("keeps the button fill, which carries white text", async () => {
    expect(await tokenOf("bg-destructive")).toBe("destructive");
    for (const theme of ["light", "dark"] as const) {
      expect(contrast([1, 1, 1], token("destructive", theme))).toBeGreaterThanOrEqual(4.5);
    }
  });
});
