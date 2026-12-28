// A long text of unfinished marks would take the patterns below seconds.
const MAX_LENGTH = 4_000;

/** AI answers can hold Markdown, which the app shows as plain text. Keeps list dashes, and stars that mark nothing (`5 * 3`, `*.example.com`). */
export function withoutMarkdown(text: string) {
  // Code is set aside first, so the stars of a path like `src/**` stay.
  const code: string[] = [];
  return text
    .slice(0, MAX_LENGTH)
    .replace(/`([^`\n]+)`/g, (_, inside: string) => {
      code.push(inside);
      return "\uE000";
    })
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*(\S(?:[^\n]*?\S)?)\*\*/g, "$1")
    .replace(/(^|[\s(])\*([^\s*.](?:[^*\n]*[^\s*])?)\*(?=$|[\s).,:;!?])/gm, "$1$2")
    .replace(/\uE000/g, () => code.shift() ?? "");
}
