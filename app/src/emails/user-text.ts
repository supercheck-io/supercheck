/**
 * Text that users type (names of people, organizations and projects), made safe to put in an email to someone else:
 * one line, a limited length, and nothing a mail app would turn into a link. React escapes the HTML.
 */

const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

/** The cleaned name, or "" when nothing readable is left, so the caller can word the sentence without it. */
export function userText(value: string | null | undefined, maxLength = 60): string {
  // Cut first: the patterns below are slow on a very long value.
  // NFKC turns look-alikes such as a full-width colon or a one-dot leader into the plain character.
  const cleaned = (value ?? "").slice(0, 500).normalize("NFKC").slice(0, 500)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}<>]+/gu, " ")
    // Invisible and direction-changing characters. Joiners stay inside words (Persian, Indic) and emoji, U+FE0F after an emoji.
    .replace(/(?![\u200C\u200D\uFE0F])[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/(?<!\p{Extended_Pictographic})\uFE0F/gu, "")
    .replace(/((?<=[\p{L}\p{M}])[\u200C\u200D](?=[\p{L}\p{M}])|(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}]\uFE0F?)\u200D(?=\p{Extended_Pictographic}))|[\u200C\u200D]/gu, "$1")
    // "=?utf-8?b?...?=" in a subject is decoded by the mail app, so it could hide anything.
    .replace(/=\?|\?=/g, " ")
    .replace(/\u3002/g, ".")
    // Web and email addresses, with or without a scheme.
    .replace(/\S*:\/\/\S*|\b(?:https?|mailto|tel|sms):\S*|\bwww\.\S*|\S+@\S+\.\S+|\S+\.\S+\/\S*/giu, " ")
    // Phone numbers, but not "2024-2025".
    .replace(/\+?\p{Nd}(?:[\s\p{P}\p{S}\p{M}\u200C\u200D]*\p{Nd}){6,}\p{M}*/gu, (digits) => (/^(?:19|20)\d\d ?[-–/] ?(?:19|20)\d\d$/.test(digits) ? digits : " "))
    // Any other scheme ("skype:joe"); "Team: QA" stays.
    .replace(/:(?=\S)/g, " ")
    // "acme.io" becomes "acme io"; "Acme Inc." and "J. Smith" stay (same rule as nameSchema).
    .replace(/(?<=\S)\.(?=[\p{L}\p{M}\p{N}\u200C\u200D]{2})/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!/[\p{L}\p{N}]/u.test(cleaned)) return "";
  const characters = Array.from(cleaned);
  const short = characters.length > maxLength ? `${characters.slice(0, maxLength - 1).join("").trimEnd()}…` : cleaned;
  // Isolated, so a right-to-left name cannot reorder the words around it.
  return RTL.test(short) ? `\u2068${short}\u2069` : short;
}

/** An email address to show, or "" when it is not a plain one. */
export const userEmailText = (value: string | null | undefined): string =>
  value && value.length <= 254 && /^[\w.!#$%&'*+/=?^`{|}~-]+@[\p{L}\p{N}.-]+$/u.test(value) ? value : "";

/** "A", "A and B", "A, B and 3 more". */
export function shortList(items: string[], max = 5): string {
  const shown = items.length > max ? [...items.slice(0, max), `${items.length - max} more`] : items;
  return shown.length < 2 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}
