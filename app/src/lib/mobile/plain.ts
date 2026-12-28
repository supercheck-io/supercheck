// A long text of unfinished marks would take the patterns below seconds.
const MAX_LENGTH = 4_000;

/** AI answers can hold Markdown, which the app shows as plain text. Keeps list dashes, and stars that mark nothing (`5 * 3`, `*.example.com`). */
export const withoutMarkdown = (text: string) =>
  text
    .slice(0, MAX_LENGTH)
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*(\S(?:[^\n]*?\S)?)\*\*/g, "$1")
    .replace(/(^|[\s(])\*([^\s*.](?:[^*\n]*[^\s*])?)\*(?=$|[\s).,:;!?])/gm, "$1$2")
    .replace(/`([^`\n]+)`/g, "$1");
