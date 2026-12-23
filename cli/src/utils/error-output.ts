import { classifyError } from './error-codes.js'
import { authHint, type ApiRequestError } from './errors.js'
import { redact } from './redact.js'

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** Server text can quote names people typed: keep line breaks, drop what could drive the terminal. */
const printable = (text: string): string => text.replace(/[^\P{Cc}\n\t]/gu, ' ')
const oneLine = (text: string): string => text.replace(/\p{Cc}/gu, ' ')

/** One line per rejected field, or null when the shape is not one the API uses for validation. */
function fieldLines(details: unknown): string[] | null {
  if (Array.isArray(details) && details.length > 0) {
    const lines = details.map((item) => {
      if (typeof item === 'string') return `- ${item}`
      if (!isRecord(item) || typeof item.message !== 'string') return null
      const field = typeof item.field === 'string' ? item.field : Array.isArray(item.path) ? item.path.join('.') : ''
      return field ? `- ${field}: ${item.message}` : `- ${item.message}`
    })
    return lines.every((line): line is string => line !== null) ? lines : null
  }
  // zod's flattened form.
  if (isRecord(details) && (isRecord(details.fieldErrors) || Array.isArray(details.formErrors))) {
    const form = Array.isArray(details.formErrors) ? details.formErrors.map((message) => `- ${String(message)}`) : []
    const fields = Object.entries(isRecord(details.fieldErrors) ? details.fieldErrors : {})
      .flatMap(([field, messages]) => (Array.isArray(messages) ? messages : [messages]).map((message) => `- ${field}: ${String(message)}`))
    return [...form, ...fields]
  }
  return null
}

/**
 * A failed API request for a person: what the server said, the fields it named and what to do next.
 * A shape not understood is printed as received. JSON mode does not use this and keeps every field.
 */
export function describeApiError(error: ApiRequestError, hasCredentials: boolean): { message: string; lines: string[]; hint: string | null; code?: string } {
  // Redacted while still structured: a masked key is recognised by its name, not by the text around it.
  const body = redact(error.responseBody)
  const reason = isRecord(body) ? [body.error, body.message].find((value) => typeof value === 'string' && value.trim() !== '') as string | undefined : undefined
  const next = classifyError(error, hasCredentials)?.nextActions[0]
  const hint = authHint(error) ?? (next ? `Next: \`${next.command.replace(/ --json$/, '')}\` (${next.why})` : null)
  if (reason === undefined) {
    const raw = typeof body === 'string' ? body.trim() : body ? JSON.stringify(body, null, 2) : ''
    return { message: error.statusCode ? `The server answered ${error.statusCode} without a reason.` : 'The request failed.', lines: raw ? [printable(raw)] : [], hint }
  }
  const { details, ...rest } = body as Record<string, unknown>
  const lines = fieldLines(details) ?? (details === undefined || details === null || details === reason ? [] : [typeof details === 'string' ? details : JSON.stringify(details, null, 2)])
  const printed = (key: string, value: unknown) => key === 'success' || (key === 'code' && typeof value === 'string') || ((key === 'error' || key === 'message') && value === reason)
  const extra = Object.fromEntries(Object.entries(rest).filter(([key, value]) => !printed(key, value)))
  if (Object.keys(extra).length > 0) lines.push(JSON.stringify(extra, null, 2))
  return { message: oneLine(reason), lines: lines.map(printable), hint, ...(typeof rest.code === 'string' ? { code: oneLine(rest.code) } : {}) }
}
