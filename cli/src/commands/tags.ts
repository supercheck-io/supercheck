import { ApiRequestError, CLIError, ExitCode } from '../utils/errors.js'
import { Command } from 'commander'
import { createAuthenticatedClient } from '../api/authenticated-client.js'
import { logger } from '../utils/logger.js'
import { output, outputDetail, outputMutation } from '../output/formatter.js'
import { withSpinner } from '../utils/spinner.js'
import { tagColorError, tagNameError } from '../utils/tag-validation.js'

export const tagCommand = new Command('tag')
  .description('Manage tags')

tagCommand
  .command('list')
  .description('List all tags')
  .action(async () => {
    const client = createAuthenticatedClient()
    const { data } = await withSpinner(
      'Fetching tags',
      () => client.get<Record<string, unknown>[]>('/api/tags'),
    )

    output(data, {
      columns: [
        { key: 'id', header: 'ID' },
        { key: 'name', header: 'Name' },
        { key: 'color', header: 'Color' },
      ],
    })
  })

tagCommand
  .command('create <name>')
  .description('Create a new tag')
  .option('--color <color>', 'Tag color (hex)')
  .action(async (name: string, options: { color?: string }) => {
    const trimmedName = name.trim()
    const nameError = tagNameError(trimmedName)
    if (nameError) throw new CLIError(nameError, ExitCode.ConfigError)
    const colorError = tagColorError(options.color)
    if (colorError) throw new CLIError(colorError, ExitCode.ConfigError)
    const client = createAuthenticatedClient()
    const { data } = await withSpinner(
      'Creating tag',
      () => client.post<Record<string, unknown>>('/api/tags', {
        name: trimmedName,
        color: options.color,
      }),
    ).catch((error: unknown) => {
      if (error instanceof ApiRequestError && error.statusCode === 409) throw new CLIError(`Tag '${trimmedName}' already exists`, ExitCode.ApiError, { status: error.statusCode })
      throw error
    })

    logger.success(`Tag "${trimmedName}" created (${data.id})`)
    outputDetail(data)
  })

tagCommand
  .command('update <id>')
  .description('Rename a tag or change its color')
  .option('--name <name>', 'New tag name')
  .option('--color <color>', 'New tag color (hex)')
  .action(async (id: string, options: { name?: string; color?: string }) => {
    if (!id.trim()) throw new CLIError('A tag ID is required.', ExitCode.ConfigError)
    if (options.name === undefined && options.color === undefined) throw new CLIError('Pass --name and/or --color.', ExitCode.ConfigError)
    const requestedName = options.name?.trim()
    const nameError = requestedName === undefined ? null : tagNameError(requestedName)
    if (nameError) throw new CLIError(nameError, ExitCode.ConfigError)
    const colorError = tagColorError(options.color)
    if (colorError) throw new CLIError(colorError, ExitCode.ConfigError)
    const client = createAuthenticatedClient()
    const update = (name: string | undefined) => client.put<Record<string, unknown>>(`/api/tags/${encodeURIComponent(id)}`, {
      ...(name !== undefined && { name }),
      ...(options.color !== undefined && { color: options.color }),
    })
    const { data } = await withSpinner('Updating tag', () => update(requestedName).catch(async (error: unknown) => {
      // Servers up to 1.8 need the name on every update, so send the current one with the color.
      const needsName = error instanceof ApiRequestError && error.statusCode === 400 &&
        (error.responseBody as { error?: unknown } | undefined)?.error === 'Tag name is required'
      if (requestedName !== undefined || !needsName) throw error
      const { data: tags } = await client.get<{ id: string; name: string }[]>('/api/tags')
      const current = tags.find((tag) => tag.id.toLowerCase() === id.toLowerCase())
      if (!current) throw new ApiRequestError(`Tag "${id}" not found`, 404)
      return update(current.name)
    })).catch((error: unknown) => {
      if (requestedName !== undefined && error instanceof ApiRequestError && error.statusCode === 409) throw new CLIError(`Tag '${requestedName}' already exists`, ExitCode.ApiError, { status: error.statusCode })
      throw error
    })

    const canonicalId = typeof data.id === 'string' && data.id ? data.id : id.toLowerCase()
    logger.success(`Tag ${canonicalId} updated`)
    outputMutation({ ...data, id: canonicalId, action: 'updated' })
  })

tagCommand
  .command('delete <id>')
  .description('Delete a tag')
  .option('--force', 'Skip confirmation')
  .action(async (id: string, options: { force?: boolean }) => {
    if (!id.trim()) throw new CLIError('A tag ID is required.', ExitCode.ConfigError)
    if (!options.force) {
      const { confirmPrompt } = await import('../utils/prompt.js')
      await confirmPrompt(`Delete tag ${id}?`, { default: false })
    }

    const client = createAuthenticatedClient()
    const response = await withSpinner(
      'Deleting tag',
      () => client.delete<{ id?: string; deletedTag?: { id?: string } }>(`/api/tags/${encodeURIComponent(id)}`),
    ) as { data?: { id?: string; deletedTag?: { id?: string } } } | undefined
    const canonicalId = response?.data?.deletedTag?.id ?? response?.data?.id ?? id.toLowerCase()
    logger.success(`Tag ${canonicalId} deleted`)
    outputMutation({ id: canonicalId, deleted: true })
  })
