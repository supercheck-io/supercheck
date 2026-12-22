import type { CSSProperties } from "react";

/**
 * Badge style for a tag's own colour (#rrggbb). The text is mixed with the theme's foreground, because people can
 * pick any colour and the plain one is often too faint to read in light or dark mode.
 */
export function tagStyle(color: string | null | undefined): CSSProperties {
  if (!color) return {};
  return {
    backgroundColor: `${color}20`,
    borderColor: `${color}40`,
    color: `color-mix(in oklab, ${color} 50%, var(--foreground))`,
  };
}
