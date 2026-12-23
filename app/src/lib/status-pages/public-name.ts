export type PublicNameFields = { name: string; headline?: string | null };

/** The name visitors and subscribers see: the public headline, or the internal title when no headline is set. */
export function publicStatusPageName(page: PublicNameFields): string {
  return page.headline?.trim() || page.name;
}
