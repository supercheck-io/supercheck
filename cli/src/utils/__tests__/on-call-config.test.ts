import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApiClient } from '../../api/client.js'
import { assertReferencesResolvable } from '../../commands/deploy.js'
import { generateConfigContent } from '../../commands/pull.js'
import { managedKinds, supercheckConfigSchema } from '../../config/schema.js'
import { changeProblems } from '../definition-problems.js'
import { managedState } from '../managed.js'
import { reconcile } from '../reconcile.js'
import { buildLocalResources, escalationPolicyToDefinition, fetchRemoteResources, onCallScheduleToDefinition } from '../resources.js'

const id = (n: string) => `019a0000-0000-7000-8000-0000000000${n}`
const [PRIMARY, POLICY, CHANNEL, SAM, PRIYA, API, WEB] = ['a1', 'a2', 'a3', 'b1', 'b2', 'c1', 'c2'].map(id) as [string, string, string, string, string, string, string]

const schedule = {
  id: PRIMARY, name: 'Primary', timezone: 'Europe/Berlin', rotation: 'weekly', handoffTime: '09:00', handoffWeekday: 1 as number | null,
  members: [{ id: PRIYA, name: 'Priya' }, { id: SAM, name: 'Sam' }], covers: [], onCallNow: null, next: null,
}
const policy = {
  id: POLICY, name: 'Production', repeatCount: 1, askAgainMinutes: null as number | null, callUnanswered: true, wholeProject: true,
  steps: [
    { targetType: 'schedule', targetId: PRIMARY, waitMinutes: 5, targetName: 'Primary' },
    { targetType: 'user', targetId: SAM, waitMinutes: 10, targetName: 'Sam' },
    { targetType: 'channel', targetId: CHANNEL, waitMinutes: 15, targetName: 'Ops chat' },
  ],
  services: [{ id: WEB, name: 'Web' }, { id: API, name: 'API' }],
}
const get = jest.fn(async (path: string): Promise<{ data: unknown }> => {
  if (path === '/api/on-call/schedules') return { data: { schedules: [schedule] } }
  if (path === '/api/on-call/policies') return { data: { policies: [policy], severities: ['sev1'] } }
  if (path === '/api/notification-providers') return { data: [{ id: CHANNEL, name: 'Ops chat', type: 'slack', config: {} }] }
  return { data: [] }
})
const client = { getBaseUrl: () => 'https://example.com', get } as unknown as ApiClient
const parse = (extra: object) => supercheckConfigSchema.parse({ schemaVersion: '1.0', project: { organization: 'org', project: 'project' }, ...extra })
const pulled = { onCallSchedules: [onCallScheduleToDefinition(schedule)], escalationPolicies: [escalationPolicyToDefinition(policy)] }

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'supercheck-on-call-')); get.mockClear() })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const localFrom = (config: ReturnType<typeof parse>) => {
  const state = managedState(client, { organization: { id: 'org' }, project: { id: 'project' } }, join(dir, 'supercheck.config.ts'))
  return { state, local: state.resolveTests(state.apply(buildLocalResources(config, dir))) }
}
const plan = async (config: ReturnType<typeof parse>) =>
  reconcile(localFrom(config).local, await fetchRemoteResources(client, managedKinds(config)), { deleteMissing: true }).filter((change) => change.type !== 'notificationProvider')

describe('on-call as config', () => {
  it('reports no change right after a pull', async () => {
    expect((await plan(parse(pulled))).map(({ action, type }) => `${action} ${type}`)).toEqual(['no-change onCallSchedule', 'no-change escalationPolicy'])
  })

  it('keeps the next person in turn through a pull, and sees when it is taken out', async () => {
    const steps = [policy.steps[0]!, { ...policy.steps[0]!, next: true as const }]
    const original = get.getMockImplementation()!
    get.mockImplementation(async (path: string) => ({ data: path === '/api/on-call/policies' ? { policies: [{ ...policy, steps }] } : path === '/api/on-call/schedules' ? { schedules: [schedule] } : [] }))
    const definition = escalationPolicyToDefinition({ ...policy, steps })
    expect(definition.steps).toEqual([{ targetType: 'schedule', targetId: PRIMARY, waitMinutes: 5 }, { targetType: 'schedule', targetId: PRIMARY, waitMinutes: 5, next: true }])
    const actions = async (escalationPolicy: object) => (await plan(parse({ ...pulled, escalationPolicies: [escalationPolicy] }))).map(({ action, type }) => `${action} ${type}`)
    expect(await actions(definition)).toEqual(['no-change onCallSchedule', 'no-change escalationPolicy'])
    expect(await actions({ ...definition, steps: [0, 1].map(() => ({ targetType: 'schedule', targetId: PRIMARY, waitMinutes: 5 })) })).toEqual(['no-change onCallSchedule', 'update escalationPolicy'])
    get.mockImplementation(original)
  })

  it('pulls and compares calling people who do not answer, and leaves it alone when the config does not say', async () => {
    const definition = escalationPolicyToDefinition(policy)
    expect(definition.callUnanswered).toBe(true)
    expect(generateConfigContent({ orgId: 'org', projectId: 'project', baseUrl: 'https://example.com', monitors: [], jobs: [], variables: [], tags: [], notificationProviders: [], statusPages: [], ...pulled })).toMatch(/callUnanswered["']?: true/)
    const actions = async (escalationPolicy: object) => (await plan(parse({ ...pulled, escalationPolicies: [escalationPolicy] }))).map(({ action, type }) => `${action} ${type}`)
    expect(await actions({ ...definition, callUnanswered: false })).toEqual(['no-change onCallSchedule', 'update escalationPolicy'])
    const older: Record<string, unknown> = { ...definition }
    delete older.callUnanswered
    expect(parse({ ...pulled, escalationPolicies: [older] }).escalationPolicies![0]).not.toHaveProperty('callUnanswered')
    expect(await actions(older)).toEqual(['no-change onCallSchedule', 'no-change escalationPolicy'])
  })

  it('leaves the weekday out of a daily schedule, which the server returns as null', () => {
    const daily = onCallScheduleToDefinition({ ...schedule, rotation: 'daily', handoffWeekday: null })
    expect(daily).not.toHaveProperty('handoffWeekday')
    expect(() => parse({ onCallSchedules: [daily] })).not.toThrow()
  })

  it('accepts a pulled schedule that everyone has left', async () => {
    const empty = onCallScheduleToDefinition({ ...schedule, members: [] })
    expect(parse({ onCallSchedules: [empty] }).onCallSchedules![0]!.memberIds).toEqual([])
  })

  it('refuses a new schedule, or a change to one, without people before anything is deployed', async () => {
    const problems = async (definition: object) => changeProblems(await plan(parse({ ...pulled, onCallSchedules: [definition] })), [])
    expect(await problems({ name: 'Night', timezone: 'UTC', rotation: 'daily', handoffTime: '09:00', memberIds: [] })).toEqual(['onCallSchedule/Night: memberIds needs at least one person'])
    expect(await problems({ ...pulled.onCallSchedules[0], memberIds: [] })).toEqual(['onCallSchedule/Primary: memberIds needs at least one person'])
  })

  it('sees a changed order of people, and not a changed order of services', async () => {
    const config = parse({
      onCallSchedules: [{ ...pulled.onCallSchedules[0], memberIds: [SAM, PRIYA] }],
      escalationPolicies: [{ ...pulled.escalationPolicies[0], serviceIds: [WEB, API] }],
    })
    expect((await plan(config)).map(({ action, type }) => `${action} ${type}`)).toEqual(['update onCallSchedule', 'no-change escalationPolicy'])
  })

  it('never reads or prunes on-call for a config that does not have it', async () => {
    expect(await plan(parse({}))).toEqual([])
    expect(get.mock.calls.some(([path]) => path.startsWith('/api/on-call'))).toBe(false)
  })

  it('prunes a policy the config no longer has', async () => {
    expect((await plan(parse({ ...pulled, escalationPolicies: [] }))).map(({ action, type }) => `${action} ${type}`)).toEqual(['no-change onCallSchedule', 'delete escalationPolicy'])
  })

  it('writes both to the pulled config', () => {
    const content = generateConfigContent({ orgId: 'org', projectId: 'project', baseUrl: 'https://example.com', monitors: [], jobs: [], variables: [], tags: [], notificationProviders: [], statusPages: [], ...pulled })
    expect(content).toContain('onCallSchedules: [')
    expect(content).toContain('escalationPolicies: [')
    expect(content).not.toContain('targetName')
  })

  it('finds a schedule and a channel by name, and refuses an unknown one before any write', async () => {
    const named = (target: string) => parse({
      onCallSchedules: pulled.onCallSchedules,
      notificationProviders: [{ id: CHANNEL, name: 'Ops chat', type: 'slack', config: {} }],
      escalationPolicies: [{ name: 'New', steps: [{ targetType: 'schedule', targetId: target, waitMinutes: 5 }, { targetType: 'channel', targetId: 'Ops chat', waitMinutes: 5 }] }],
    })
    const found = localFrom(named('Primary'))
    expect(found.local.find((item) => item.type === 'escalationPolicy')?.definition.steps).toEqual([
      { targetType: 'schedule', targetId: PRIMARY, waitMinutes: 5 }, { targetType: 'channel', targetId: CHANNEL, waitMinutes: 5 },
    ])
    const { local, state } = localFrom(named('Primry'))
    expect(() => assertReferencesResolvable(reconcile(local, []), state)).toThrow('Primry')
  })

  it.each([
    ['a weekly schedule without a weekday', { onCallSchedules: [{ ...pulled.onCallSchedules[0], handoffWeekday: undefined }] }],
    ['a daily schedule with a weekday', { onCallSchedules: [{ ...pulled.onCallSchedules[0], rotation: 'daily' }] }],
    ['the same person twice', { onCallSchedules: [{ ...pulled.onCallSchedules[0], memberIds: [SAM, SAM] }] }],
    ['an unknown time zone', { onCallSchedules: [{ ...pulled.onCallSchedules[0], timezone: 'Mars/Base' }] }],
    ['a person by name', { escalationPolicies: [{ name: 'P', steps: [{ targetType: 'user', targetId: 'Sam', waitMinutes: 5 }] }] }],
    ['no steps', { escalationPolicies: [{ name: 'P', steps: [] }] }],
    ['two policies for the whole project', { escalationPolicies: [pulled.escalationPolicies[0], { ...pulled.escalationPolicies[0], id: undefined, name: 'Other', serviceIds: [] }] }],
    ['one service in two policies', { escalationPolicies: [pulled.escalationPolicies[0], { ...pulled.escalationPolicies[0], id: undefined, name: 'Other', wholeProject: false }] }],
  ])('refuses %s', (_name, extra) => {
    expect(() => parse(extra)).toThrow()
  })
})
