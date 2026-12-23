import { z } from 'zod'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { CLIError, ExitCode } from './errors.js'

/** Resolves service UUIDs or names; the service list is fetched at most once per command. */
export function serviceResolver() {
  let services: Promise<{ services: Array<{ id: string; name: string }>; truncated?: boolean }> | undefined
  return async (value: string): Promise<string> => {
    // A service may be named like a UUID; only a valid RFC 4122 id skips the name lookup.
    if (z.string().guid().safeParse(value).success) return value
    services ??= createAuthenticatedClient().get<{ services: Array<{ id: string; name: string }>; truncated?: boolean }>('/api/sre/services').then((r) => r.data)
    const data = await services
    // A cut list could hide a second service with the same name, so a name only resolves against the full list.
    if (data.truncated) throw new CLIError(`This project has too many services to match "${value}" by name. Pass the service UUID (supercheck service list --json).`, ExitCode.ConfigError)
    const matches = data.services.filter((service) => service.name.toLowerCase() === value.toLowerCase())
    if (matches.length !== 1) {
      const reason = matches.length ? `More than one service is named "${value}".` : `No service named "${value}".`
      throw new CLIError(`${reason} Pass the service UUID (supercheck service list --json).`, ExitCode.ConfigError)
    }
    return matches[0]!.id
  }
}
