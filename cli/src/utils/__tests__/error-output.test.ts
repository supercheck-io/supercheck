import { afterEach, describe, expect, it } from '@jest/globals'
import { describeApiError } from '../error-output.js'
import { ApiRequestError } from '../errors.js'

const failed = (status: number, body: unknown) => new ApiRequestError(`API request failed: GET /api/x → ${status}`, status, body)

describe('describeApiError', () => {
  const token = process.env.SUPERCHECK_TOKEN
  afterEach(() => {
    if (token === undefined) delete process.env.SUPERCHECK_TOKEN
    else process.env.SUPERCHECK_TOKEN = token
  })

  it('leads with what the server said', () => {
    expect(describeApiError(failed(404, { error: 'Monitor not found' }), true)).toEqual({ message: 'Monitor not found', lines: [], hint: null })
  })

  it.each([
    [[{ field: 'name', message: 'Required' }, { path: ['config', 'port'], message: 'Too big' }, { message: 'Bad body' }], ['- name: Required', '- config.port: Too big', '- Bad body']],
    [['First problem', 'Second problem'], ['- First problem', '- Second problem']],
    [{ formErrors: ['Pick one'], fieldErrors: { testIds: ['Required', 'Not a list'] } }, ['- Pick one', '- testIds: Required', '- testIds: Not a list']],
    ['target must be public', ['target must be public']],
    // Not a known shape: shown as received.
    [[{ row: 1 }], ['[\n  {\n    "row": 1\n  }\n]']],
  ])('lists the rejected fields of %j', (details, lines) => {
    expect(describeApiError(failed(400, { success: false, error: 'Validation failed', details }), true)).toMatchObject({ message: 'Validation failed', lines })
  })

  it('keeps other facts from the server and masks credentials', () => {
    const { lines, code } = describeApiError(failed(409, { error: 'In use', code: 'IN_USE', jobs: ['Nightly'], apiKey: 'sk-not-for-the-terminal' }), true)
    expect(code).toBe('IN_USE')
    expect(lines.join('\n')).toContain('Nightly')
    expect(lines.join('\n')).not.toContain('sk-not-for-the-terminal')
  })

  it.each([
    [502, '<html>Bad gateway</html>', 'The server answered 502 without a reason.', ['<html>Bad gateway</html>']],
    [500, {}, 'The server answered 500 without a reason.', ['{}']],
    [500, '', 'The server answered 500 without a reason.', []],
  ])('says so when a %i has no reason', (status, body, message, lines) => {
    expect(describeApiError(failed(status, body), true)).toMatchObject({ message, lines })
  })

  it('suggests the next step', () => {
    expect(describeApiError(failed(403, { error: 'Insufficient permissions' }), true).hint).toBe('Next: `supercheck whoami` (Check the role and project of the current credential)')
    delete process.env.SUPERCHECK_TOKEN
    expect(describeApiError(failed(401, { error: 'Invalid or expired CLI token' }), true).hint).toContain('supercheck login --reauth')
  })
})
