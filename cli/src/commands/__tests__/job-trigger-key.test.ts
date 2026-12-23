import { jest, it, expect, afterAll } from '@jest/globals'

jest.spyOn(process.stdout, 'write').mockImplementation(() => true)
jest.spyOn(console, 'error').mockImplementation(() => undefined)
const realFetch = global.fetch
const mockFetch = jest.fn<typeof fetch>()
global.fetch = mockFetch
const savedKey = process.env.SUPERCHECK_TRIGGER_KEY
process.env.SUPERCHECK_TRIGGER_KEY = 'job_0123456789abcdef0123456789abcdef'
afterAll(() => {
  global.fetch = realFetch
  if (savedKey === undefined) delete process.env.SUPERCHECK_TRIGGER_KEY
  else process.env.SUPERCHECK_TRIGGER_KEY = savedKey
})

const { jobCommand } = await import('../jobs.js')
const { authHint } = await import('../../utils/errors.js')

it('job trigger blames the trigger key when the server rejects it', async () => {
  mockFetch.mockResolvedValue(new Response(JSON.stringify({ error: 'Invalid or expired API key' }), { status: 401, headers: { 'content-type': 'application/json' } }))
  const error = await jobCommand.parseAsync(['node', 'job', 'trigger', '018f0000-0000-7000-8000-000000000001']).catch((e: unknown) => e)
  expect(String(mockFetch.mock.calls[0]?.[0])).toContain('/trigger')
  expect(authHint(error)).toContain('SUPERCHECK_TRIGGER_KEY')
})
