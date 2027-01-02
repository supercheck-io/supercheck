import { verifyContext, describeTarget, managedState, rejectAmbiguousCreates } from '../utils/managed.js'
import { checkPlan } from './deploy.js'
import { getOutputFormat } from '../output/formatter.js'
import { Command } from 'commander'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { loadConfig } from '../config/loader.js'
import { logger } from '../utils/logger.js'
import {
  reconcile,
  changeSummary,
  formatChangePlan,
  reportSecretsNotCompared,
} from '../utils/reconcile.js'
import { buildLocalResources, fetchRemoteResources } from '../utils/resources.js'
import { managedKinds } from '../config/schema.js'
import { withSpinner } from '../utils/spinner.js'
import { rejectGlobTestRefs } from '../utils/validation.js'


export const diffCommand = new Command('diff')
  .description('Preview changes between local config and the remote Supercheck project')
  .option('--config <path>', 'Path to config file')
  .option('--delete', 'Preview pruning remote resources absent from config, including ones created elsewhere. Keeps organization schedules and unsupported resources.', false)
  .action(async (options: { config?: string; delete?: boolean }) => {
    const cwd = process.cwd()
    const { config, configPath, declaredBaseUrl } = await loadConfig({ cwd, configPath: options.config })
    const client = createAuthenticatedClient(config.api?.baseUrl)

    const builtLocal = buildLocalResources(config, cwd)
    rejectGlobTestRefs(builtLocal)
    const context = await verifyContext(client, config, false, declaredBaseUrl)
    logger.info(`Target: ${describeTarget(context)}`)
  const state = managedState(client, context, configPath)
  logger.newline()

    const { localResources, remoteResources } = await withSpinner(
      'Comparing local and remote resources...',
      async () => {
        const remote = await fetchRemoteResources(client, managedKinds(config))
        const local = state.resolveTests(state.apply(builtLocal, remote, cwd))
        return { localResources: local, remoteResources: remote }
      },
      { successText: 'Resources compared' },
    )

    logger.debug(`Local: ${localResources.length} resources, Remote: ${remoteResources.length} resources`)

    // The checks of deploy, so a plan shown here is one that deploy accepts.
    rejectAmbiguousCreates(localResources, remoteResources)
    const all = reconcile(localResources, remoteResources, { deleteMissing: options.delete === true })
    const changes = all.filter((change) => options.delete === true || change.action !== 'delete')
    await checkPlan(client, changes, remoteResources, state, { preview: true, config, cwd })
    if (getOutputFormat() !== 'json') formatChangePlan(changes, options.delete === true ? [] : all.filter((change) => change.action === 'delete'))
    const secrets = reportSecretsNotCompared(changes)
    if (getOutputFormat() === 'json') logger.output(JSON.stringify({ status: 'preview', context, hasChanges: changes.some((change) => change.action !== 'no-change'), summary: changes.reduce<Record<string, number>>((acc, change) => ({ ...acc, [change.action]: (acc[change.action] ?? 0) + 1 }), {}), changes: changes.map(changeSummary), ...secrets }))
  })
