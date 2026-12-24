import { Command, Option } from 'commander'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { output, outputDetail } from '../output/formatter.js'
import { withSpinner } from '../utils/spinner.js'
import { CLIError, withRouteCheck } from '../utils/errors.js'
import { parseInstant } from './maintenance.js'

const STATUSES = ['in_progress', 'succeeded', 'failed', 'rolled_back'] as const

type Env = Record<string, string | undefined>

/**
 * Commit, author, run link and a per-run reference from GitHub Actions or GitLab CI, so a deploy job only needs
 * `--service`. The reference is the same for every call in one run and environment, so "in_progress" then
 * "succeeded" update one deploy.
 */
export function detectCi(env: Env, environment: string) {
  if (env.GITHUB_ACTIONS === 'true') {
    const run = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : undefined
    return {
      source: 'ci' as const,
      commitSha: env.GITHUB_SHA,
      author: env.GITHUB_ACTOR,
      url: run,
      sourceRef: env.GITHUB_RUN_ID
        ? `github:${env.GITHUB_REPOSITORY ?? ''}:${env.GITHUB_RUN_ID}:${env.GITHUB_RUN_ATTEMPT ?? '1'}:${environment}`.slice(0, 255)
        : undefined,
    }
  }
  if (env.GITLAB_CI === 'true') {
    return {
      source: 'ci' as const,
      commitSha: env.CI_COMMIT_SHA,
      commitMessage: env.CI_COMMIT_TITLE,
      author: env.GITLAB_USER_LOGIN,
      url: env.CI_PIPELINE_URL,
      sourceRef: env.CI_PIPELINE_ID
        ? `gitlab:${env.CI_PROJECT_PATH ?? ''}:${env.CI_PIPELINE_ID}:${environment}`.slice(0, 255)
        : undefined,
    }
  }
  return {}
}

/** An ISO 8601 flag as the API takes it, or an error that names the flag. */
function instant(flag: string, value: string | undefined): string | undefined {
  if (!value) return undefined
  try { return parseInstant(value) } catch (error) {
    if (error instanceof CLIError) throw new CLIError(`${flag}: ${error.message}`, error.exitCode)
    throw error
  }
}

const drop = (body: Record<string, unknown>) => Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined && v !== ''))

export const deploymentsCommand = new Command('deployments')
  .alias('deployment')
  .description('Record deploys of your services and list them')

deploymentsCommand
  .command('record')
  .description('Record a deploy. In GitHub Actions or GitLab CI the commit, author, run link and run reference are filled in')
  .requiredOption('--service <name>', 'Service name from the service catalog')
  .option('--env <environment>', 'Environment', 'production')
  .option('--release <version>', 'Release version or tag (shown as the deploy version)')
  .option('--commit <sha>', 'Commit SHA')
  .option('--message <text>', 'Commit message or release notes title')
  .option('--author <name>', 'Who deployed')
  .option('--url <url>', 'Link to the pipeline, release or pull request')
  .addOption(new Option('--status <status>', 'Deploy status').choices([...STATUSES]).default('succeeded'))
  .option('--ref <reference>', 'Your own reference for this deploy; repeat calls with the same one update it')
  .option('--started-at <iso>', 'When the deploy started (ISO 8601)')
  .option('--finished-at <iso>', 'When the deploy finished (ISO 8601)')
  .action(async (opts: Record<string, string | undefined>) => {
    const environment = opts.env ?? 'production'
    const ci = detectCi(process.env, environment)
    const body = drop({
      service: opts.service,
      environment,
      version: opts.release,
      commitSha: opts.commit ?? ci.commitSha,
      commitMessage: opts.message ?? ('commitMessage' in ci ? ci.commitMessage : undefined),
      author: opts.author ?? ci.author,
      url: opts.url ?? ci.url,
      status: opts.status,
      source: ci.source,
      sourceRef: opts.ref ?? ci.sourceRef,
      deployedAt: instant('--started-at', opts.startedAt),
      finishedAt: instant('--finished-at', opts.finishedAt),
    })
    const { data } = await withSpinner('Recording deploy', () =>
      withRouteCheck(() => createAuthenticatedClient().post<{ created: boolean; deployment: Record<string, unknown> }>('/api/sre/deployments', body, { retries: 0 })),
    )
    outputDetail({ ...data.deployment, created: data.created })
  })

deploymentsCommand
  .command('list')
  .description('List recorded deploys, newest first')
  .option('--service <name>', 'Only this service')
  .option('--env <environment>', 'Only this environment')
  .option('--since <iso>', 'Only deploys at or after this time (ISO 8601)')
  .option('--limit <n>', 'How many to show (1-200)', '50')
  .action(async (opts: Record<string, string | undefined>) => {
    const query = new URLSearchParams(drop({ service: opts.service, environment: opts.env, since: instant('--since', opts.since), limit: opts.limit }) as Record<string, string>)
    const { data } = await withSpinner('Fetching deploys', () =>
      withRouteCheck(() => createAuthenticatedClient().get<{ deployments: Record<string, unknown>[] }>(`/api/sre/deployments?${query}`)),
    )
    output(data.deployments, { columns: [
      { key: 'deployedAt', header: 'Deployed' },
      { key: 'serviceName', header: 'Service' },
      { key: 'environment', header: 'Environment' },
      { key: 'version', header: 'Version' },
      { key: 'status', header: 'Status' },
      { key: 'commitSha', header: 'Commit', format: (value) => (typeof value === 'string' ? value.slice(0, 7) : '-') },
    ] })
  })
