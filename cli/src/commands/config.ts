import { redact } from '../utils/redact.js'
import { Command } from 'commander'
import { loadConfig } from '../config/loader.js'
import { logger } from '../utils/logger.js'
import { getOutputFormat, output } from '../output/formatter.js'
import { validateStatusPageDefinition } from '../utils/status-pages.js'
import { failOnProblems, offlineProblems } from '../utils/definition-problems.js'
import { deployedResources } from '../utils/managed.js'

export const configCommand = new Command('config')
  .description('Configuration management')

configCommand
  .command('validate')
  .description('Validate supercheck.config.ts')
  .option('--offline', 'Validate local-only configuration without cloud project identity')
  .option('--config <path>', 'Path to config file')
  .action(async (options: { config?: string; offline?: boolean }) => {
    const { config, configPath, warnings: configWarnings = [] } = await loadConfig({ configPath: options.config, offline: options.offline })
    const statusPages = Array.isArray(config.statusPages) ? config.statusPages : []
    for (const page of statusPages) validateStatusPageDefinition(page as unknown as Record<string, unknown>, String(page.name))
    const isDeployed = deployedResources(configPath)
    const found = [
      ...(config.notificationProviders ?? []).map((item) => ({ type: 'notificationProvider' as const, name: item.name, id: item.id, definition: item })),
      ...(config.monitors ?? []).map((item) => ({ type: 'monitor' as const, name: item.name, id: item.id, definition: item })),
      ...(config.jobs ?? []).map((item) => ({ type: 'job' as const, name: item.name, id: item.id, definition: item })),
      ...(config.requirements ?? []).map((item) => ({ type: 'requirement' as const, name: item.title, id: item.id, definition: item })),
    ].map((item) => offlineProblems(item, isDeployed(item)))
    const newWarnings = found.flatMap((item) => item.warnings)
    for (const warning of newWarnings) logger.warn(warning)
    const warnings = [...configWarnings, ...newWarnings]
    failOnProblems(found.flatMap((item) => item.problems), warnings)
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
