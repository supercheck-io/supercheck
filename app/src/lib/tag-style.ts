import type { CSSProperties } from "react";

/**
 * Badge style for a tag's own colour (#rrggbb). The text is mixed with the theme's foreground, because people can
 * pick any colour and the plain one is often too faint to read in light or dark mode. Inside a tooltip, whose
 * background is the opposite of the page's, pass its text colour: "--primary-foreground".
 */
export function tagStyle(
  color: string | null | undefined,
  textToken: "--foreground" | "--primary-foreground" = "--foreground",
): CSSProperties {
  if (!color) return {};
  return {
    backgroundColor: `${color}20`,
    borderColor: `${color}40`,
    color: `color-mix(in oklab, ${color} 50%, var(${textToken}))`,
  };
}
