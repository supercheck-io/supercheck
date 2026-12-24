/**
 * Replaces NUL characters and halves of a cut emoji with U+FFFD in every string of a value. Postgres jsonb cannot hold
 * either, so test output or a response body with one would make the whole result fail to save.
 */
export function replaceNul<T>(value: T): T {
  if (typeof value === 'string') {
    return value
      .replaceAll('\u0000', '\uFFFD')
      .replace(/\p{Surrogate}/gu, '\uFFFD') as T;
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
