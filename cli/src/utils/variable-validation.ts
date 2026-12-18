const VARIABLE_KEY = /^[A-Z][A-Z0-9_]{3,19}$/
const RESERVED_VARIABLE_KEYS = ['PATH', 'HOME', 'USER', 'NODE_ENV', 'PORT']

/** Same key rules as the API variable validation; returns an error message, or null when valid. */
export function variableKeyError(key: string): string | null {
  if (!VARIABLE_KEY.test(key)) {
    return 'Variable key must be 4–20 characters: an uppercase letter, then uppercase letters, digits or underscores.'
  }
  if (key.startsWith('SUPERCHECK_') || RESERVED_VARIABLE_KEYS.includes(key)) {
    return `${key} is reserved. Keys cannot start with SUPERCHECK_ or be PATH, HOME, USER, NODE_ENV or PORT.`
  }
  return null
}
