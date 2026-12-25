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
import { extractUuidFromFilename } from '../utils/slug.js'
import { isUuid } from '../utils/paths.js'
import { withSpinner } from '../utils/spinner.js'
import { failOnProblems, linksOf, offlineProblems } from '../utils/definition-problems.js'
import { deployedResources } from '../utils/managed.js'

export const validateCommand = new Command('validate')
  .description('Validate local test scripts and the monitors, jobs and other resources in the config (monitors are checked offline)')
  .option('--config <path>', 'Path to config file')
  .action(async (options: { config?: string }) => {
    const cwd = process.cwd()
    const { config, configPath, warnings: configWarnings = [] } = await loadConfig({ cwd, configPath: options.config })
    const warnings: string[] = [...configWarnings]

    const localResources = buildLocalResources(config, cwd)
    const tests = localResources.filter((r) => r.type === 'test')

    // Everything the API's rules say about the config without a network call, reported together.
    rejectGlobTestRefs(localResources)
    const localTestNames = new Set(tests.map((t) => t.name))
    const localProviders = new Set(localResources.filter((r) => r.type === 'notificationProvider').map((r) => r.name))
    const warn = (warning: string) => { warnings.push(warning); logger.warn(warning) }
    const problems: string[] = []
    const isDeployed = deployedResources(configPath)
    for (const resource of localResources) {
      const found = offlineProblems(resource, isDeployed(resource))
      problems.push(...found.problems)
      found.warnings.forEach(warn)
      if (resource.type === 'statusPage') validateStatusPageDefinition(resource.definition, resource.name)
      const testRefs = (resource.type === 'requirement' || resource.type === 'job') && Array.isArray(resource.definition.tests) ? resource.definition.tests.map(String) : []
      const links = linksOf(resource.type, resource.definition)
      for (const text of [...testRefs, ...links.filter(([type]) => type === 'test').map(([, ref]) => ref)]) {
        // Same id classification as the deploy resolver (managed.ts).
        if (extractUuidFromFilename(text) === undefined && !localTestNames.has(text.replace(/^_supercheck_\//, ''))) warn(`${resource.type}/${resource.name}: test reference "${text}" matches no local test file; it must already be deployed.`)
      }
      for (const [type, text] of links) {
        if (type === 'notificationProvider' && !isUuid(text.toLowerCase()) && !localProviders.has(text)) warn(`${resource.type}/${resource.name}: notification provider "${text}" is not in this config; it must already be deployed.`)
      }
    }
    failOnProblems(problems, warnings)
    const monitors = localResources.filter((r) => r.type === 'monitor')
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