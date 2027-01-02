/** At most `max` characters, never ending in half an emoji: a lone half is not valid text and a receiver can refuse the whole message. */
export const cutText = (value: string, max: number) => value.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
