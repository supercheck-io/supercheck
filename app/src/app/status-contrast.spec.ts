import { readFileSync } from "node:fs";
import { join } from "node:path";

type Rgb = [number, number, number];

const css = readFileSync(join(__dirname, "globals.css"), "utf8");
const light = css.slice(css.indexOf(":root"), css.indexOf(".dark {"));

/** The sRGB value (0 to 1, gamma encoded) of an oklch token of the light theme. */
function token(name: string): Rgb {
  const match = light.match(new RegExp(`--${name}: oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)\\)`));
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
