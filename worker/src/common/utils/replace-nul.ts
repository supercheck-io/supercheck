/**
 * Replaces NUL characters with U+FFFD in every string of a value. Postgres text and jsonb cannot hold NUL, so test
 * output or a response body with one would make the whole result fail to save.
 */
export function replaceNul<T>(value: T): T {
  if (typeof value === 'string') {
    return value.replaceAll('\u0000', '\uFFFD') as T;
  }
  if (Array.isArray(value)) return value.map(replaceNul) as T;
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        replaceNul(key),
        replaceNul(item),
      ]),
    ) as T;
  }
  return value;
}
