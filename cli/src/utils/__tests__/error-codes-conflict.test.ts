import { describe, it, expect } from '@jest/globals'
import { classifyError } from '../error-codes.js'
import { ApiRequestError, authHint } from '../errors.js'

describe('classifyError', () => {
  it('gives a duplicate (409) a stable CONFLICT code', () => {
    expect(classifyError(new ApiRequestError('exists', 409))?.code).toBe('CONFLICT')
  })

  it('points a rejected trigger key at SUPERCHECK_TRIGGER_KEY, not at the CLI token', () => {
    const saved = process.env.SUPERCHECK_TOKEN
    process.env.SUPERCHECK_TOKEN = 'sck_live_valid'
    try {
      const error = new ApiRequestError('rejected', 401)
      error.triggerKey = true
      expect(authHint(error)).toContain('SUPERCHECK_TRIGGER_KEY')
      const result = classifyError(error)
      expect(result?.code).toBe('TOKEN_INVALID')
      expect(result?.nextActions[0].command).toContain('SUPERCHECK_TRIGGER_KEY')
    } finally { if (saved === undefined) delete process.env.SUPERCHECK_TOKEN; else process.env.SUPERCHECK_TOKEN = saved }
  })
})
