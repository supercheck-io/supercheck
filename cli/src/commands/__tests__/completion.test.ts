import { describe, expect, it } from '@jest/globals'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Argument, Command, Option } from 'commander'
import { suggest } from '../completion.js'

const program = () => {
  const root = new Command('supercheck').option('--json', 'JSON output').option('--quiet', 'Less output')
  const run = new Command('run').description('Inspect runs\nMore detail')
  run.addCommand(new Command('list').description('List runs').addOption(new Option('--status <status>', 'Filter').choices(['failed', 'passed'])).option('-l, --limit [n]', 'Page size').option('--config <path>', 'Config file'))
  run.addCommand(new Command('get').description('Show a run').argument('<id>'))
  root.addCommand(run)
  root.addCommand(new Command('secret'), { hidden: true })
  root.addCommand(new Command('shell').addArgument(new Argument('<name>').choices(['bash', 'zsh'])))
  return root
}
const values = (...words: string[]) => suggest(program(), words).map((item) => item.value)

describe('suggest', () => {
  it.each<[string[], string[]]>([
    [[''], ['run', 'shell', 'help']],
    [['r'], ['run']],
    [['run', ''], ['list', 'get', 'help']],
    // Global options may come first, and `help` names a command too.
    [['--json', 'run', 'l'], ['list']],
    [['help', 'ru'], ['run']],
    [['run', 'list', '--status', ''], ['failed', 'passed']],
    [['run', 'list', '--status', 'p'], ['passed']],
    [['run', 'list', '--status', 'failed', '--li'], ['--limit']],
    [['run', 'list', '--status=failed', '--conf'], ['--config']],
    [['shell', 'z'], ['zsh']],
    // Nothing to offer: the shell completes files.
    [['run', 'list', '--config', ''], []],
    [['run', 'get', 'some-id', ''], []],
    [['nope', ''], []],
  ])('%j → %j', (words, expected) => {
    expect(values(...words)).toEqual(expected)
  })

  it('offers the options of the command and the global ones once', () => {
    expect(values('run', 'list', '--')).toEqual(['--status', '--limit', '--config', '--help', '--json', '--quiet'])
  })

  it('describes each command in one line', () => {
    expect(suggest(program(), ['run'])).toEqual([{ value: 'run', description: 'Inspect runs' }])
  })
})

describe('supercheck completion', () => {
  const entry = fileURLToPath(new URL('../../bin/supercheck.ts', import.meta.url))
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', entry, 'completion', ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', SUPERCHECK_TOKEN: '', SUPERCHECK_CONFIG_DIR: '/nonexistent' } })

  it('completes the real commands without a login', () => {
    const { status, stdout } = run('suggest', '--', 'monitor', 'cre')
    expect(status).toBe(0)
    expect(stdout).toMatch(/^create\tCreate a new monitor/)
  })

  it('prints a script bash accepts', () => {
    const { stdout } = run('bash')
    expect(stdout).toContain('complete -o default -F _supercheck supercheck')
    expect(spawnSync('bash', ['-n'], { input: stdout, encoding: 'utf8' })).toMatchObject({ status: 0, stderr: '' })
  })

  it('names the supported shells for another one', () => {
    const { status, stderr } = run('tcsh')
    expect(status).toBe(1)
    expect(stderr).toContain('bash, zsh, fish')
  })
})
