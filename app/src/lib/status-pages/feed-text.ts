/**
 * Text as a feed may carry it: a responder can paste a coloured log line, and one control character makes the whole
 * XML document invalid. Tabs and line breaks stay.
 */
export function withoutControlCharacters(text: string): string {
  return text.toWellFormed().replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g, "");
}
