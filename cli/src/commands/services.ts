import { Command } from 'commander'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { getOutputFormat, output, outputDetail } from '../output/formatter.js'
import { logger } from '../utils/logger.js'
import { withSpinner } from '../utils/spinner.js'

export const serviceCommand = new Command('service').alias('services').description('Inspect the AI SRE service catalog')

serviceCommand.command('list').description('List services').action(async () => {
  const { data } = await withSpinner('Fetching services', () => createAuthenticatedClient().get<{ services: Record<string, unknown>[]; truncated?: boolean }>('/api/sre/services'))
  if (data.truncated) logger.warn('Showing only the first services returned by the server; the catalog is larger than one page.')
  output(data.services, { columns: [
    { key: 'id', header: 'ID' }, { key: 'name', header: 'Name' }, { key: 'tier', header: 'Tier' },
    { key: 'environment', header: 'Environment' }, { key: 'ownerTeam', header: 'Owner' }, { key: 'status', header: 'Status' },
  ] })
})

async function getService(id: string) {
  return withSpinner('Fetching service', () => createAuthenticatedClient().get<Record<string, unknown>>(`/api/sre/services/${encodeURIComponent(id)}`))
}

serviceCommand.command('get <id>').description('Get service details, health, and dependencies').action(async (id: string) => {
  const { data } = await getService(id)
  if (getOutputFormat() === 'json') outputDetail(data)
  else {
    const detail = { ...data }
    delete detail.success
    outputDetail(detail)
  }
})

serviceCommand.command('health <id>').description('Get the latest service health snapshot').action(async (id: string) => {
  const { data } = await getService(id)
  outputDetail(((data.health as Record<string, unknown> | null) ?? { health: 'unknown' }))
})

serviceCommand.command('dependencies <id>').description('List upstream and downstream dependencies').action(async (id: string) => {
  id = id.toLowerCase() // ids come back lowercase; an uppercase argument would label every edge "related"
  const { data } = await getService(id)
  output((data.dependencies as Record<string, unknown>[]) ?? [], { columns: [
    {
      key: 'sourceServiceId',
      header: 'Direction',
      format: (_value, row) => row.sourceServiceId === id ? 'upstream (depends on)' : row.targetServiceId === id ? 'downstream (depended on by)' : 'related',
    },
    {
      key: 'targetServiceId',
      header: 'Related Service ID',
      format: (_value, row) => String(row.sourceServiceId === id ? row.targetServiceId ?? '-' : row.sourceServiceId ?? '-'),
    },
    { key: 'source', header: 'Source' },
    { key: 'confidence', header: 'Confidence' },
    { key: 'status', header: 'Status' },
    { key: 'lastSeenAt', header: 'Last Seen' },
  ] })
})
