import { redact } from '../utils/redact.js'
import { Command } from 'commander'
import { loadConfig } from '../config/loader.js'
import { logger } from '../utils/logger.js'
import { getOutputFormat, output } from '../output/formatter.js'
import { CLIError, ExitCode } from '../utils/errors.js'
import { validateStatusPageDefinition } from '../utils/status-pages.js'
import { monitorDefinitionProblems } from '../utils/monitor-definition.js'

export const configCommand = new Command('config')
  .description('Configuration management')

configCommand
  .command('validate')
  .description('Validate supercheck.config.ts')
  .option('--offline', 'Validate local-only configuration without cloud project identity')
  .option('--config <path>', 'Path to config file')
  .action(async (options: { config?: string; offline?: boolean }) => {
    const { config, configPath, warnings = [] } = await loadConfig({ configPath: options.config, offline: options.offline })
    const statusPages = Array.isArray(config.statusPages) ? config.statusPages : []
    for (const page of statusPages) validateStatusPageDefinition(page as unknown as Record<string, unknown>, String(page.name))
    const monitorFailures = (Array.isArray(config.monitors) ? config.monitors : []).flatMap((monitor) =>
      monitorDefinitionProblems(monitor as unknown as Record<string, unknown>).map((problem) => `monitor/${String(monitor.name)}: ${problem}`),
    )
    if (monitorFailures.length > 0) {
      for (const failure of monitorFailures) logger.error(failure)
      throw new CLIError(`Validation failed for ${monitorFailures.length} monitor problem(s).`, ExitCode.ConfigError, {
        problems: monitorFailures,
        ...(warnings.length > 0 ? { warnings } : {}),
      })
    }
    if (getOutputFormat() === 'json') logger.output(JSON.stringify({ valid: true, configPath, project: config.project, ...(warnings.length > 0 ? { warnings } : {}) }))
    logger.success(`Valid configuration loaded from ${configPath}`)
    logger.info(`  Organization: ${config.project.organization}`)
    logger.info(`  Project:      ${config.project.project}`)
  })

configCommand
  .command('print')
  .description('Print the resolved configuration')
  .option('--offline', 'Print local-only configuration without cloud project identity')
  .option('--config <path>', 'Path to config file')
  .action(async (options: { config?: string; offline?: boolean }) => {
    const { config } = await loadConfig({ configPath: options.config, offline: options.offline })
    const redacted = redact(config as unknown as Record<string, unknown>)
    if (getOutputFormat() === 'table') logger.output(JSON.stringify(redacted, null, 2))
    else output(redacted)
  })
