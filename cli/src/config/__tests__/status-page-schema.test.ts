import { describe, expect, it } from '@jest/globals'
import { jobDefinitionSchema, monitorDefinitionSchema, requirementDefinitionSchema, statusPageDefinitionSchema } from '../schema.js'

describe('status page schema', () => {
  it('leaves absent notification flags undefined (no defaults)', () => {
    const parsed = statusPageDefinitionSchema.parse({ name: 'A', notifications: { allowRssFeed: false } })
    expect(parsed.notifications).toEqual({ allowRssFeed: false })
  })

  it('accepts all branding keys as #RGB or #RRGGBB and rejects other formats', () => {
    const branding = {
      bodyBackgroundColor: '#ffffff', fontColor: '#333333', lightFontColor: '#666666', greens: '#2ecc71', yellows: '#f1c40f', oranges: '#e67e22',
      blues: '#3498db', reds: '#e74c3c', borderColor: '#ecf0f1', graphColor: '#3498db', linkColor: '#3498db', noData: '#bdc3c7',
    }
    expect(statusPageDefinitionSchema.parse({ name: 'A', branding }).branding).toEqual(branding)
    expect(statusPageDefinitionSchema.parse({ name: 'A', branding: { reds: '#fff', fontColor: '#AbC' } }).branding).toEqual({ reds: '#fff', fontColor: '#AbC' })
    expect(() => statusPageDefinitionSchema.parse({ name: 'A', branding: { reds: 'red' } })).toThrow()
    expect(() => statusPageDefinitionSchema.parse({ name: 'A', branding: { reds: '#ffff' } })).toThrow()
    expect(() => statusPageDefinitionSchema.parse({ name: 'A', branding: { reds: '#gggggg' } })).toThrow()
    expect(() => statusPageDefinitionSchema.parse({ name: 'A', branding: { unknown: '#ffffff' } })).toThrow()
  })

  it('mirrors the server limits so a bad value fails before any write', () => {
    for (const supportUrl of ['', 'help@example.com', 'https://example.com/help', 'mailto:help@example.com']) {
      expect(statusPageDefinitionSchema.safeParse({ name: 'A', supportUrl }).success).toBe(true)
    }
    for (const bad of [
      { supportUrl: 'nonsense' }, { supportUrl: 'ftp://example.com' }, { supportUrl: 'mailto:garbage' }, { supportUrl: 'a@b.c' }, { customDomain: 'not a domain' }, { name: 'x'.repeat(256) },
      { headline: 'x'.repeat(256) }, { description: 'x'.repeat(2001) },
      { components: [{ name: 'c', monitors: Array.from({ length: 101 }, (_, i) => `m${i}`) }] },
      { components: [{ name: 'c', description: 'x'.repeat(2001) }] }, { components: [{ name: 'c', position: 1001 }] },
    ]) {
      expect(statusPageDefinitionSchema.safeParse({ name: 'A', ...bad }).success).toBe(false)
    }
    expect(statusPageDefinitionSchema.safeParse({ name: 'A', customDomain: '' }).success).toBe(true)
  })

  it('accepts timezone, customDomain and subdomain', () => {
    expect(statusPageDefinitionSchema.parse({ name: 'A', timezone: 'UTC', customDomain: 'status.example.com', subdomain: 'abc' })).toMatchObject({ timezone: 'UTC', customDomain: 'status.example.com' })
    expect(statusPageDefinitionSchema.parse({ name: 'A', timezone: 'Europe/Berlin' }).timezone).toBe('Europe/Berlin')
  })

  it('takes an address in the form the server accepts', () => {
    expect(statusPageDefinitionSchema.parse({ name: 'A', address: ' Harbor-Goods ' }).address).toBe('harbor-goods')
    expect(statusPageDefinitionSchema.safeParse({ name: 'A', address: '' }).success).toBe(true)
    for (const address of ['ab', '-shop', 'shop-', 'my_shop', 'a.b.c', 'a'.repeat(41)]) {
      expect(statusPageDefinitionSchema.safeParse({ name: 'A', address }).success).toBe(false)
    }
  })

  it('validates timezone as an IANA zone like the server', () => {
    for (const timezone of ['UTC', 'Asia/Kolkata', 'America/New_York', '']) {
      expect(statusPageDefinitionSchema.safeParse({ name: 'A', timezone }).success).toBe(true)
    }
    for (const timezone of ['Mars/Olympus', 'Not/AZone', 'x'.repeat(51)]) {
      expect(statusPageDefinitionSchema.safeParse({ name: 'A', timezone }).success).toBe(false)
    }
  })
})

describe('requirement schema', () => {
  it('validates fields strictly', () => {
    expect(requirementDefinitionSchema.parse({ title: 'R', priority: 'low', tags: ['a'], tests: ['x'] })).toBeTruthy()
    expect(() => requirementDefinitionSchema.parse({ title: '' })).toThrow()
    expect(() => requirementDefinitionSchema.parse({ title: 'R', priority: 'urgent' })).toThrow()
    expect(() => requirementDefinitionSchema.parse({ title: 'R', externalUrl: 'nope' })).toThrow()
    expect(requirementDefinitionSchema.parse({ title: 'R', externalUrl: '', description: '', externalId: '' })).toBeTruthy()
    expect(() => requirementDefinitionSchema.parse({ title: 'R', extra: 1 })).toThrow()
  })
})

describe('other schema rules', () => {
  it('mirrors the server language pattern', () => {
    expect(statusPageDefinitionSchema.parse({ name: 'A', language: 'pt-BR' })).toBeTruthy()
    expect(() => statusPageDefinitionSchema.parse({ name: 'A', language: 'EN' })).toThrow()
    expect(() => statusPageDefinitionSchema.parse({ name: 'A', language: 'en-us' })).toThrow()
  })

  it('drops alertOnRecovery from a job alertConfig like the server does, so deploy is idempotent', () => {
    const job = jobDefinitionSchema.parse({ name: 'Nightly', tests: ['a'], alertConfig: { enabled: true, alertOnRecovery: true, alertOnSuccess: true } })
    expect(job.alertConfig).toEqual({ enabled: true, alertOnSuccess: true })
    const monitor = monitorDefinitionSchema.parse({ name: 'M', type: 'website', target: 'https://example.com', alertConfig: { enabled: true, alertOnRecovery: true } })
    expect(monitor.alertConfig).toEqual({ enabled: true, alertOnRecovery: true })
  })

  it('rejects job tags with a clear message', () => {
    const result = jobDefinitionSchema.safeParse({ name: 'Nightly', tests: ['a'], tags: ['x'] })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0].message).toBe('Jobs do not support tags; remove `tags` from job "Nightly"')
  })
})

describe('requirement externalUrl', () => {
  it('accepts http(s) and "" but rejects other schemes like the server does', () => {
    for (const externalUrl of ['https://jira.example.com/X-1', 'http://example.com', '']) {
      expect(requirementDefinitionSchema.safeParse({ title: 'R', externalUrl }).success).toBe(true)
    }
    for (const externalUrl of ['javascript:alert(1)', 'ftp://example.com', 'mailto:a@b.co']) {
      expect(requirementDefinitionSchema.safeParse({ title: 'R', externalUrl }).success).toBe(false)
    }
  })
})

describe('server length limits caught by validate', () => {
  const monitor = { name: 'm', type: 'website', target: 'https://example.com' }
  it('rejects more than 10 monitor tags', () => {
    const tags = Array.from({ length: 11 }, (_, i) => `t${i}`)
    expect(monitorDefinitionSchema.safeParse({ ...monitor, tags }).success).toBe(false)
    expect(monitorDefinitionSchema.safeParse({ ...monitor, tags: tags.slice(0, 10) }).success).toBe(true)
  })
  it('rejects names over 255 characters', () => {
    expect(monitorDefinitionSchema.safeParse({ ...monitor, name: 'x'.repeat(256) }).success).toBe(false)
    expect(jobDefinitionSchema.safeParse({ name: 'x'.repeat(256), tests: ['a'] }).success).toBe(false)
  })
  it('caps job description at 2000 characters and tests at 50 like the server', () => {
    expect(jobDefinitionSchema.safeParse({ name: 'J', description: 'x'.repeat(2000), tests: ['a'] }).success).toBe(true)
    expect(jobDefinitionSchema.safeParse({ name: 'J', description: 'x'.repeat(2001), tests: ['a'] }).success).toBe(false)
    expect(jobDefinitionSchema.safeParse({ name: 'J', tests: Array.from({ length: 50 }, (_, i) => `t${i}`) }).success).toBe(true)
    expect(jobDefinitionSchema.safeParse({ name: 'J', tests: Array.from({ length: 51 }, (_, i) => `t${i}`) }).success).toBe(false)
  })
})
