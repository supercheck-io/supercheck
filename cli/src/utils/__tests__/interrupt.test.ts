import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deploymentLock } from '../managed.js'
import { finishWrite } from '../interrupt.js'

let dir: string
let release: () => void
let now: number
const exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
const locked = () => existsSync(join(dir, 'supercheck.state.json.lock'))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'supercheck-interrupt-'))
  now = 1_000_000
  jest.spyOn(Date, 'now').mockImplementation(() => now)
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
  exit.mockClear()
  release = deploymentLock(join(dir, 'supercheck.config.ts'))
})
afterEach(() => { release(); rmSync(dir, { recursive: true, force: true }) })

/** A write that ends when `done` is called, and tells whether it was recorded. */
function write() {
  let done = () => {}
  const state = { recorded: false }
  const finished = finishWrite(async () => {
    await new Promise<void>((resolve) => { done = resolve })
    state.recorded = true
  })
  return { state, end: async () => { done(); await finished } }
}

describe('stopping a deploy', () => {
  it.each([['SIGINT', 130], ['SIGTERM', 143]] as const)('exits at once on %s when nothing is being written', async (signal, code) => {
    process.emit(signal, signal)
    expect(exit).toHaveBeenCalledWith(code)
    expect(locked()).toBe(false)
  })

  it('exits at once between two writes', async () => {
    await write().end()
    expect(exit).not.toHaveBeenCalled()
    process.emit('SIGINT', 'SIGINT')
    expect(exit).toHaveBeenCalledWith(130)
  })

  it.each([['SIGINT', 130], ['SIGTERM', 143]] as const)('lets the write in progress finish first on %s', async (signal, code) => {
    const { state, end } = write()
    process.emit(signal, signal)
    expect(exit).not.toHaveBeenCalled()
    expect(locked()).toBe(true)
    await end()
    expect(state.recorded).toBe(true)
    expect(exit.mock.calls).toEqual([[code]])
    expect(locked()).toBe(false)
  })

  it('takes the copy that npx forwards for the same press', async () => {
    const { end } = write()
    process.emit('SIGINT', 'SIGINT')
    now += 20
    process.emit('SIGINT', 'SIGINT')
    expect(exit).not.toHaveBeenCalled()
    await end()
    expect(exit).toHaveBeenCalledWith(130)
  })

  it('does not wait after a second press', async () => {
    const { state, end } = write()
    process.emit('SIGINT', 'SIGINT')
    now += 1000
    process.emit('SIGINT', 'SIGINT')
    expect(exit).toHaveBeenCalledWith(130)
    expect(state.recorded).toBe(false)
    await end()
  })
})
