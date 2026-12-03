/**
 * One icon colour per action, the same on every page (DESIGN.md "Action icons"). Colour the icon only,
 * inside outline or ghost buttons, icon-only buttons and menu items; icons in default or destructive
 * buttons inherit the button colour. Destructive menu items use `DropdownMenuItem variant="destructive"`.
 */
export const ACTION_ICON = {
  edit: "text-action-edit",
  open: "text-action-open",
  run: "text-action-run",
  resume: "text-action-run",
  pause: "text-action-pause",
  copy: "text-action-neutral",
  download: "text-action-neutral",
  upload: "text-action-neutral",
  refresh: "text-action-neutral",
  settings: "text-action-neutral",
  archive: "text-action-neutral",
  delete: "text-destructive-foreground",
  ai: "text-ai",
} as const;

export type ActionIconKey = keyof typeof ACTION_ICON;
