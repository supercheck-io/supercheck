import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, linkSync } from 'node:fs'
import { dirname, posix, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { constants as osConstants, hostname } from 'node:os'
import { z } from 'zod'
import type { ApiClient } from '../api/client.js'
import type { SupercheckConfig } from '../config/schema.js'
import type { LocalResource, RemoteResource } from './reconcile.js'
import { CLIError, ExitCode } from './errors.js'
import { exitAfterWrite } from './interrupt.js'
import { extractUuidFromFilename, normalizeTestRef } from './slug.js'
import { withStepTargets } from './escalation-steps.js'

const stateSchema = z.object({ version: z.literal(1), targets: z.record(z.string(), z.record(z.string(), z.string().guid())) }).strict()
export type ProjectContext = {
  apiUrl?: string
  organization: { id: string; name?: string | null; slug?: string | null }
  project: { id: string; name?: string | null; slug?: string | null }
}
const originOf = (url: string): string => { try { return new URL(url).origin } catch { return url } }
// Names are user-entered: flatten control characters before printing to a terminal.
const label = (r: { id: string; name?: string | null }): string => (r.name || r.id).replace(/\p{Cc}/gu, ' ').slice(0, 100)
export function describeTarget(context: ProjectContext): string {
  return `${context.apiUrl} · organization ${label(context.organization)} · project ${label(context.project)}`
}
/** Network-free: refuse a config that declares a different API origin than the active client (env or stored login URL wins). */
export function assertDeclaredOrigin(client: ApiClient, declared?: string | null): void {
  if (declared && originOf(declared) !== originOf(client.getBaseUrl())) {
    throw new CLIError(`CONTEXT_MISMATCH: Config api.baseUrl "${declared}" does not match the active API "${client.getBaseUrl()}" (from SUPERCHECK_URL or a stored login --url). Align them before syncing.`, ExitCode.ConfigError)
  }
}
// `declaredBaseUrl` is the config file's own api.baseUrl; the loaded config's value already has SUPERCHECK_URL applied.
export async function verifyContext(client: ApiClient, config: Pick<SupercheckConfig, 'project'>, allowPlaceholders = false, declaredBaseUrl?: string | null): Promise<ProjectContext> {
  assertDeclaredOrigin(client, declaredBaseUrl)
  const { data } = await client.get<ProjectContext>('/api/context')
  if (!data.organization?.id || !data.project?.id) throw new CLIError('Invalid project context response.', ExitCode.ApiError)
  for (const key of ['organization', 'project'] as const) {
    const expected = config.project[key]
    const actual = data[key]
    if (allowPlaceholders && ['my-org', 'my-project', 'unknown-org', 'unknown-project'].includes(expected)) continue
    if (expected !== actual.id && expected !== actual.slug) throw new CLIError(`CONTEXT_MISMATCH: Config ${key} "${expected}" does not match token ${key} "${actual.id}". Check whoami and SUPERCHECK_TOKEN.`, ExitCode.ConfigError)
  }
  return { ...data, apiUrl: client.getBaseUrl() }
}
const parseLock = (text: string): [number, string] => { const [pid = '', host = ''] = text.split('\n'); return [Number.parseInt(pid, 10), host.trim()] }
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}
export function deploymentLock(configPath?: string | null): () => void {
  const path = resolve(dirname(configPath ?? resolve('supercheck.config.ts')), 'supercheck.state.json.lock')
  const locked = () => new CLIError(`DEPLOY_LOCKED: Another deploy may be active. If it stopped unexpectedly, inspect and remove ${path}.`, ExitCode.ConfigError)
  const lockBody = `${process.pid}\n${hostname()}\n`
  const temporaryPath = `${path}.${randomUUID()}.tmp`
  writeFileSync(temporaryPath, lockBody, { flag: 'wx', mode: 0o600 })
  let acquired = false
  try {
  for (let attempt = 0; !acquired; attempt++) {
    try { linkSync(temporaryPath, path); acquired = true } catch (linkError) {
      // Only an existing lock is contention; EACCES, ENOSPC, EPERM etc. are real failures the operator must see.
      if ((linkError as NodeJS.ErrnoException).code !== 'EEXIST') throw linkError
      // Recover only from a lock whose owning process is verifiably gone (crash or kill); anything uncertain stays locked.
      let owner = NaN, ownerHost = ''
      try { [owner, ownerHost] = parseLock(readFileSync(path, 'utf8')) } catch { /* unreadable lock stays locked */ }
      // A PID is only meaningful on the host that wrote it; a lock from another host or container stays locked.
      if (attempt > 0 || !Number.isInteger(owner) || owner <= 0 || ownerHost !== hostname() || processAlive(owner)) throw locked()
      // Move the stale lock aside rather than deleting it, then confirm it was still the dead owner's: if another process
      // took over in between, put its lock back and stay locked. PID checks are only valid on one host / PID namespace.
      const aside = `${path}.${randomUUID()}.stale`
      try { renameSync(path, aside) } catch { throw locked() }
      let moved = NaN
      try { moved = parseLock(readFileSync(aside, 'utf8'))[0] } catch { /* treated as foreign */ }
      if (moved !== owner) { try { linkSync(aside, path) } catch { /* the other owner's lock already exists */ } }
      try { unlinkSync(aside) } catch { /* best effort */ }
      if (moved !== owner) throw locked()
    }
  }
  } finally {
    unlinkSync(temporaryPath)
  }
  let released = false
  const release = () => {
    if (released) return
    released = true
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    // Remove the lock only if it is still ours, so a late release cannot delete a successor's lock.
    try { if (readFileSync(path, 'utf8') === lockBody) unlinkSync(path) } catch { /* already removed; must not mask the deploy outcome */ }
  }
  const onSignal = (signal: NodeJS.Signals) => exitAfterWrite(() => { release(); process.exit(128 + (osConstants.signals[signal] ?? 0)) })
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  return release
}
const statePath = (configPath?: string | null) => resolve(dirname(configPath ?? resolve('supercheck.config.ts')), 'supercheck.state.json')
const key = (type: string, name: string) => `${type}:${type === 'test' ? normalizeTestRef(name) : name}`

/** Tells offline which resources are deployed already: those with an `id`, and those the state file has for any project. */
export function deployedResources(configPath?: string | null): (item: Pick<LocalResource, 'id' | 'type' | 'name'>) => boolean {
  let known = new Set<string>()
  try {
    known = new Set(Object.values(stateSchema.parse(JSON.parse(readFileSync(statePath(configPath), 'utf8'))).targets).flatMap((ids) => Object.keys(ids)))
  } catch { /* no usable state file, which only a deploy needs */ }
  return (item) => item.id !== undefined || known.has(key(item.type, item.name))
}

/** A file without `@type` says only whether it is a k6 script, and its deploy leaves the type of the test alone. */
const sameTestType = (remote: unknown, local: unknown) => (local === undefined ? remote !== 'k6' : (remote ?? 'playwright') === local)

export function managedState(client: ApiClient, context: ProjectContext, configPath?: string | null) {
  const path = statePath(configPath)
  let state: z.infer<typeof stateSchema>
  try { state = existsSync(path) ? stateSchema.parse(JSON.parse(readFileSync(path, 'utf8'))) : { version: 1, targets: {} } } catch {
    throw new CLIError(`Invalid managed state file: ${path}. Restore it before deploying; do not discard resource ownership.`, ExitCode.ConfigError)
  }
  const target = `${client.getBaseUrl()}|${context.organization.id}|${context.project.id}`
  const ids = state.targets[target] ?? {}
  const aliases: Record<string, string> = {}
  const retiredAliases = new Set<string>()
  const lookup = (type: string, ref: string): string | undefined => {
    const id = z.string().guid().safeParse(ref).success ? ref : extractUuidFromFilename(ref)
    if (!id) return aliases[key(type, ref)] ?? (retiredAliases.has(key(type, ref)) ? undefined : ids[key(type, ref)])
    let current = id
    const visited = new Set<string>()
    while (ids[`replacement:${type}:${current}`]) {
      if (visited.has(current)) throw new CLIError('Managed state contains a replacement cycle. Restore valid state before deploying.', ExitCode.ConfigError)
      visited.add(current)
      current = ids[`replacement:${type}:${current}`]
    }
    return current
  }
  const onDisk = (alias: string, cwd: string) => ['', '_supercheck_'].some((folder) => existsSync(resolve(cwd, folder, alias.slice('test:'.length))))
  return {
    path, target,
    /** The path this file knows a test by, when a file is still there. A test deployed from a file without an ID in its name is only known this way. */
    testFile(id: string, cwd: string): string | undefined {
      return Object.entries(ids).find(([alias, ownedId]) => alias.startsWith('test:') && lookup('test', ownedId) === id && onDisk(alias, cwd))?.[0].slice('test:'.length)
    },
    /**
     * Gives each local resource the ID this file (or its own `id`) ties it to. `remote` also lets a renamed test file keep
     * its test; `cwd` is the folder the test files were discovered in.
     */
    apply(local: LocalResource[], remote: RemoteResource[] = [], cwd = process.cwd()): LocalResource[] {
      // An explicit ID carries ownership through a rename; its old name must not adopt a new definition.
      for (const item of local) if (item.id) {
        const id = lookup(item.type, item.id)
        for (const [alias, ownedId] of Object.entries(ids)) {
          if (alias.startsWith(`${item.type}:`) && alias !== key(item.type, item.name) && lookup(item.type, ownedId) === id) retiredAliases.add(alias)
        }
      }
      const resolved = local.map((item) => ({ ...item, id: item.id ? lookup(item.type, item.id) : lookup(item.type, item.name) }))
      // A test's path is its identity, so a renamed file looks new. When its title matches the one test this file owns
      // whose path is gone, it is that test. Anything less certain stays a new resource. A path that this config does not
      // list can belong to another config with the same state file, so only the disk tells that it is gone.
      const claimed = new Set(resolved.filter((item) => item.type === 'test').map((item) => item.id))
      const orphans = Object.entries(ids).filter(([alias]) => alias.startsWith('test:') && !onDisk(alias, cwd))
        .map(([alias, ownedId]) => ({ alias, id: lookup('test', ownedId) })).filter(({ id }) => !claimed.has(id))
      for (const item of resolved) {
        const title = item.definition.title
        if (item.type !== 'test' || item.id || resolved.filter((other) => other.type === 'test' && !other.id && other.definition.title === title).length !== 1) continue
        const matches = orphans.filter(({ id }) => remote.some((test) => test.type === 'test' && test.id === id && test.name === title && sameTestType(test.raw.testType, item.definition.testType)))
        if (matches.length !== 1) continue
        item.id = matches[0].id
        retiredAliases.add(matches[0].alias)
      }
      for (const item of resolved) if (item.id) aliases[key(item.type, item.name)] = item.id
      return resolved
    },
    record(type: string, name: string, id: string, previousId?: string): void {
      if (!z.string().guid().safeParse(id).success) throw new CLIError('Create response did not contain a valid resource UUID. Inspect remote state before retrying.', ExitCode.ApiError)
      const before = JSON.stringify(state)
      for (const [alias, ownedId] of Object.entries(ids)) {
        if (alias.startsWith(`${type}:`) && alias !== key(type, name) && (lookup(type, ownedId) === id || (previousId && lookup(type, ownedId) === lookup(type, previousId)))) {
          delete ids[alias]
          retiredAliases.add(alias)
        }
      }
      if (previousId) for (const key of Object.keys(ids)) if (ids[key] === previousId) ids[key] = id
      ids[key(type, name)] = id
      aliases[key(type, name)] = id
      if (previousId && previousId !== id) ids[`replacement:${type}:${previousId}`] = id
      state.targets[target] = ids
      if (JSON.stringify(state) === before) return
      const temp = `${path}.${randomUUID()}.tmp`
      try { writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 }); renameSync(temp, path) }
      finally { if (existsSync(temp)) unlinkSync(temp) }
    },
    resolve(type: string, ref: string): string {
      const id = lookup(type, ref)
      if (!id) throw new CLIError(`Unresolved ${type} reference "${ref}". Deploy its definition first or use an explicit UUID.`, ExitCode.ConfigError)
      return id
    },
    resolveTests(local: LocalResource[]): LocalResource[] {
      // The server stores the provider IDs of a monitor in lower case, and refuses upper case for a job.
      const provider = (type: string, ref: unknown) => {
        const id = lookup('notificationProvider', String(ref)) ?? ref
        return type === 'monitor' && z.string().guid().safeParse(id).success ? String(id).toLowerCase() : id
      }
      return local.map((resource) => {
        const definition = { ...resource.definition }
        if (definition.alertConfig && typeof definition.alertConfig === 'object' && 'notificationProviders' in definition.alertConfig && Array.isArray(definition.alertConfig.notificationProviders)) {
          definition.alertConfig = { ...definition.alertConfig, notificationProviders: definition.alertConfig.notificationProviders.map((ref) => provider(resource.type, ref)) }
        }
        const item = { ...resource, definition }
        if (item.type === 'requirement' && Array.isArray(item.definition.tests)) {
          return { ...item, definition: { ...item.definition, tests: [...new Set(item.definition.tests.map((ref) => lookup('test', String(ref)) ?? String(ref)))].sort() } }
        }
        if (item.type === 'statusPage' && Array.isArray(item.definition.components)) {
          const components = (item.definition.components as Array<Record<string, unknown>>).map((component) => ({
            ...component,
            monitors: Array.isArray(component.monitors) ? [...new Set((component.monitors as unknown[]).map((ref) => lookup('monitor', String(ref)) ?? String(ref)))].sort() : component.monitors,
          }))
          return { ...item, definition: { ...item.definition, components } }
        }
        if (item.type === 'job' && Array.isArray(item.definition.tests)) {
          return { ...item, definition: { ...item.definition, tests: item.definition.tests.map((ref) => lookup('test', String(ref)) ?? ref) } }
        }
        if (item.type === 'escalationPolicy') {
          return { ...item, definition: { ...item.definition, steps: withStepTargets(item.definition, (type, ref) => lookup(type, ref)?.toLowerCase() ?? ref) } }
        }
        const config = item.definition.config
        if (item.type === 'monitor' && item.definition.type === 'synthetic_test' && config && typeof config === 'object' && 'testId' in config && typeof config.testId === 'string') {
          const testId = lookup('test', config.testId) ?? config.testId
          // `pull` writes the target too, but it only repeats the test: the server derives it from testId.
          return { ...item, definition: { ...item.definition, ...('target' in item.definition ? { target: testId } : {}), config: { ...config, testId } } }
        }
        return item
      })
    },
  }
}
export function rejectAmbiguousCreates(local: LocalResource[], remote: RemoteResource[]): void {
  const seen = new Map<string, LocalResource>()
  const seenIds = new Set<string>()
  for (const item of local) {
    if (item.id) {
      const identity = `${item.type}:${item.id}`
      if (seenIds.has(identity)) throw new CLIError(`Duplicate local resource ID: ${identity}. Define each resource only once.`, ExitCode.ConfigError)
      seenIds.add(identity)
    }
    const key = `${item.type}:${item.name}`
    const previous = seen.get(key)
    if (previous && (!item.id || !previous.id || item.id === previous.id)) throw new CLIError(`Duplicate local resource identity: ${key}. Give each new resource a unique name.`, ExitCode.ConfigError)
    seen.set(key, item)
  }
  const remoteIds = new Set(remote.map((existing) => `${existing.type}:${existing.id}`))
  for (const item of local) {
    // An ID that is gone from the project is planned as a create too, so it needs the same check.
    if (item.id && remoteIds.has(`${item.type}:${item.id}`)) continue
    const existing = remote.find((other) => other.type === item.type && other.name === (item.definition.title ?? item.name) && !(item.id && seenIds.has(`${other.type}:${other.id}`)))
    if (existing && seenIds.has(`${existing.type}:${existing.id}`)) {
      const label = item.type === 'test' ? 'title' : 'name'
      throw new CLIError(`Duplicate ${label}: ${item.type}/${item.name} has the ${label} "${existing.name}" of the ${item.type} that your files already manage with ID ${existing.id}. Give the new one its own ${label}.`, ExitCode.ConfigError)
    }
    if (existing) throw new CLIError(`UNMANAGED_RESOURCE: ${item.type}/${item.name} already exists with ID ${existing.id}. Names do not establish ownership. To adopt it, ${adoptStep(item, existing.id)}.`, ExitCode.ConfigError)
  }
}
/** A test has its ID in the file name, anything else in its definition. */
function adoptStep(item: LocalResource, id: string): string {
  if (item.type !== 'test') return `set id: '${id}' in its definition`
  const file = posix.basename(item.name)
  const stem = file.replace(/\.(?:pw|k6|spec)\.[jt]s$/, '')
  if (stem === file) return 'run `supercheck pull`'
  const old = extractUuidFromFilename(file)
  return `rename the file to ${(old ? stem.slice(0, -old.length) : `${stem}.`)}${id}${file.slice(stem.length)} and update the references to it`
}
