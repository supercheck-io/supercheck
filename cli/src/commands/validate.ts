import { getOutputFormat } from '../output/formatter.js'
import { Command } from 'commander'
import pc from '../utils/colors.js'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { loadConfig } from '../config/loader.js'
import { buildLocalResources } from '../utils/resources.js'
import { normalizeTestTypeForApi, rejectGlobTestRefs, validateScripts, validateScriptTypeMatch } from '../utils/validation.js'
import { CLIError, ExitCode } from '../utils/errors.js'
import { validateStatusPageDefinition } from '../utils/status-pages.js'
import { logger } from '../utils/logger.js'
import { jobCronWarning } from '../utils/cron.js'
import { extractUuidFromFilename } from '../utils/slug.js'
import { withSpinner } from '../utils/spinner.js'
import { monitorDefinitionProblems } from '../utils/monitor-definition.js'

export const validateCommand = new Command('validate')
  .description('Validate local test scripts and the monitors, jobs and other resources in the config (monitors are checked offline)')
  .option('--config <path>', 'Path to config file')
  .action(async (options: { config?: string }) => {
    const cwd = process.cwd()
    const { config, warnings: configWarnings = [] } = await loadConfig({ cwd, configPath: options.config })
    const warnings: string[] = [...configWarnings]

    const localResources = buildLocalResources(config, cwd)
    const tests = localResources.filter((r) => r.type === 'test')

    // Structural checks on jobs, requirements and status pages (no network).
    rejectGlobTestRefs(localResources)
    const localTestNames = new Set(tests.map((t) => t.name))
    for (const resource of localResources) {
      if (resource.type === 'job') {
        const warning = jobCronWarning(resource.name, resource.definition.cronSchedule as string | undefined)
        if (warning) {
          warnings.push(warning)
          logger.warn(warning)
        }
      }
      if (resource.type === 'statusPage') validateStatusPageDefinition(resource.definition, resource.name)
      if ((resource.type === 'requirement' || resource.type === 'job') && Array.isArray(resource.definition.tests)) {
        for (const ref of resource.definition.tests) {
          const text = String(ref)
          // Same id classification as the deploy resolver (managed.ts).
          if (extractUuidFromFilename(text) === undefined && !localTestNames.has(text.replace(/^_supercheck_\//, ''))) {
            const warning = `${resource.type}/${resource.name}: test reference "${text}" matches no local test file; it must already be deployed.`
            warnings.push(warning)
            logger.warn(warning)
          }
        }
      }
    }

    // Monitors: the API's offline rules (target, timeout, status codes, locations, alert thresholds), reported together.
    const monitors = localResources.filter((r) => r.type === 'monitor')
    const monitorFailures = monitors.flatMap((monitor) => monitorDefinitionProblems(monitor.definition).map((problem) => `monitor/${monitor.name}: ${problem}`))
    if (monitorFailures.length > 0) {
      for (const failure of monitorFailures) logger.error(failure)
      throw new CLIError(`Validation failed for ${monitorFailures.length} monitor problem(s).`, ExitCode.ConfigError, {
        problems: monitorFailures,
        ...(warnings.length > 0 ? { warnings } : {}),
      })
    }
    if (monitors.length > 0) logger.info(pc.green(`  ✓ ${monitors.length} monitor(s) valid`))

    if (tests.length === 0) {
      // Jobs/status pages alone were still checked structurally above; an empty project validated nothing.
      if (localResources.length === 0) throw new CLIError('No local tests or resources found to validate. Check tests.*.testMatch in supercheck.config.ts.', ExitCode.ConfigError)
      logger.success(`No local tests to validate. Checked ${localResources.length} resource(s) in the config.`)
      if (getOutputFormat() === 'json') logger.output(JSON.stringify({ status: 'success', command: 'validate', ...(warnings.length > 0 ? { warnings } : {}) }))
      return
    }

    // Only now are credentials needed: an empty project is a config error whether or not you are logged in.
    const client = createAuthenticatedClient()

    // Pre-flight: fast client-side script-type mismatch detection
    let preflightFailed = false
    for (const test of tests) {
      const script = String(test.definition?.script ?? '')
      const declaredType = normalizeTestTypeForApi(test.definition?.testType)
      const mismatch = validateScriptTypeMatch(script, declaredType)
      if (mismatch) {
        logger.error(`${test.name}: ${mismatch}`)
        preflightFailed = true
      }
    }
    if (preflightFailed) {
      throw new CLIError('Script-type mismatch detected. Fix the test type or script content before validating.', ExitCode.ConfigError)
    }

    const inputs = tests.map((test) => ({
      name: test.name,
      script: String(test.definition?.script ?? ''),
      testType: normalizeTestTypeForApi(test.definition?.testType),
    }))

    const results = await withSpinner('Validating test scripts...', async () => {
      return validateScripts(client, inputs)
    }, { successText: 'Validation complete' })

    logger.newline()
    logger.header('Validation Results')
    logger.newline()

    if (getOutputFormat() === 'json') logger.output(JSON.stringify({ results, valid: results.every((result) => result.valid), ...(warnings.length > 0 ? { warnings } : {}) }))
    let failed = 0
    for (const result of results) {
      if (result.valid) {
        logger.info(pc.green(`  ✓ ${result.name}`))
        if (result.warnings && result.warnings.length > 0) {
          logger.info(pc.yellow(`    Warnings: ${result.warnings.join(', ')}`))
        }
      } else {
        failed++
        logger.info(pc.red(`  ✗ ${result.name}`))
        logger.info(pc.gray(`    ${result.error ?? 'Validation failed'}`))
      }
    }

    logger.newline()

    if (failed > 0) {
      const problems = results.filter((result) => !result.valid).map((result) => `${result.name}: ${result.error ?? 'Validation failed'}`)
      throw new CLIError(`Validation failed for ${failed} test(s).`, ExitCode.ConfigError, { problems })
    }

    logger.success('All tests passed validation.')
  })