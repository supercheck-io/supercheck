import type { ApiClient } from '../api/client.js'

type Location = { code?: string }

/** The location codes of the server, or with '/api/locations/available' of the project. Undefined when they cannot be loaded: the server then validates on save. */
export async function fetchLocationCodes(client: Pick<ApiClient, 'get'>, path = '/api/locations'): Promise<string[] | undefined> {
  try {
    const { data } = await client.get<{ locations?: Location[]; data?: Location[] | { locations?: Location[] } }>(path)
    const list = data.locations ?? (Array.isArray(data.data) ? data.data : data.data?.locations) ?? []
    const codes = list.map((location) => location.code).filter((code): code is string => typeof code === 'string')
    return codes.length > 0 ? codes : undefined
  } catch { return undefined }
}

export function unknownLocationsMessage(codes: string[], known: string[]): string | null {
  const unknown = codes.filter((code) => !known.includes(code))
  return unknown.length > 0 ? `Unknown location code${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Available: ${known.join(', ')}.` : null
}
