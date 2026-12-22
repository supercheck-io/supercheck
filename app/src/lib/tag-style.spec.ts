import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tagStyle } from "./tag-style";

type Triple = [number, number, number];
const css = readFileSync(join(__dirname, "../app/globals.css"), "utf8");

/** A theme token from globals.css as OKLab, for the light (":root") or dark (".dark") block. */
function token(theme: ":root" | ".dark", name: string): Triple {
  const block = css.slice(css.indexOf(`\n${theme} {`));
  const [, l, c, h] = block.match(new RegExp(`\\s${name}: oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)\\)`))!.map(Number);
  return [l, c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)];
}

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toGamma = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
const hexToRgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as Triple;

function rgbToOklab(rgb: Triple): Triple {
  const [r, g, b] = rgb.map(toLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function oklabToRgb([L, a, b]: Triple): Triple {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => toGamma(Math.min(1, Math.max(0, v)))) as Triple;
}

function contrast(a: Triple, b: Triple): number {
  const [hi, lo] = [a, b]
    .map((rgb) => rgb.map(toLinear))
    .map(([r, g, blue]) => 0.2126 * r + 0.7152 * g + 0.0722 * blue)
    .sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Contrast of the tag's text on its own tinted background, over a surface of the theme. */
function tagContrast(color: string, theme: ":root" | ".dark", surface: string, textToken?: "--primary-foreground"): number {
  const style = tagStyle(color, textToken);
  const [, percent, foreground] = String(style.color).match(/ (\d+)%, var\((.+?)\)/)!;
  const alpha = parseInt(String(style.backgroundColor).slice(7), 16) / 255;
  const share = Number(percent) / 100;
  const own = rgbToOklab(hexToRgb(color));
  const text = oklabToRgb(token(theme, foreground).map((v, i) => own[i] * share + v * (1 - share)) as Triple);
  const under = oklabToRgb(token(theme, surface));
  return contrast(text, hexToRgb(color).map((v, i) => v * alpha + under[i] * (1 - alpha)) as Triple);
}

describe("tagStyle", () => {
  it("mixes the text with the theme foreground so any picked colour stays readable", () => {
    expect(tagStyle("#F59E0B")).toEqual({
      backgroundColor: "#F59E0B20",
      borderColor: "#F59E0B40",
      color: "color-mix(in oklab, #F59E0B 35%, var(--foreground))",
    });
  });

  it("mixes with the tooltip's own text colour inside a tooltip", () => {
    expect(tagStyle("#F59E0B", "--primary-foreground").color).toBe("color-mix(in oklab, #F59E0B 35%, var(--primary-foreground))");
  });

  const channel = ["00", "33", "66", "99", "CC", "FF"];
  const colors = channel.flatMap((r) => channel.flatMap((g) => channel.map((b) => `#${r}${g}${b}`)));

  it.each([
    ["light mode", ":root"],
    ["dark mode", ".dark"],
  ] as const)("keeps every colour at 4.5:1 or more in %s, black and white included", (_name, theme) => {
    const tooFaint = (check: (color: string) => number) => colors.filter((color) => check(color) < 4.5);
    for (const surface of ["--background", "--card", "--popover", "--muted"]) {
      expect(tooFaint((color) => tagContrast(color, theme, surface))).toEqual([]);
    }
    // A tooltip sits on the primary colour.
    expect(tooFaint((color) => tagContrast(color, theme, "--primary", "--primary-foreground"))).toEqual([]);
  });

  it.each([null, undefined, ""])("leaves a tag without a colour to the badge: %p", (color) => {
    expect(tagStyle(color)).toEqual({});
  });
});
