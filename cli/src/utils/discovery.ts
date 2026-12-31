import { readdirSync, statSync, readFileSync } from 'node:fs'
import nodePath, { resolve, basename } from 'node:path'
import { CLIError, ExitCode } from './errors.js'
import { logger } from './logger.js'
import { extractUuidFromFilename } from './slug.js'

export interface DiscoveredFile {
  absolutePath: string
  relativePath: string
  filename: string
  type: 'playwright' | 'k6'
}

/**
 * Match files against a simple glob pattern.
 * Supports: ** (any depth), * (any chars in segment), ? (one char), {a,b} (either)
 */
export function matchGlob(filePath: string, pattern: string): boolean {
  // Use safe placeholders (no regex special chars) to protect globs during escaping
  const withPlaceholders = pattern
    .replace(/\/\*\*\//g, '__GLOBSTAR_SLASH__') // Handle /**/ explicitly to support zero-or-more dirs
    .replace(/\*\*/g, '__GLOBSTAR__')
    .replace(/\*/g, '__STAR__')
    .replace(/\?/g, '__QMARK__')

  // Escape all regex-special characters in the remaining literal text
  const escaped = withPlaceholders.replace(/[.+?^${}()|[\]\\]/g, '\\$&')

  // Restore glob wildcards as regex equivalents
  const regexStr = escaped
    .replace(/\\\{([^{}]*,[^{}]*)\\\}/g, (_, options: string) => `(?:${options.replace(/,/g, '|')})`)
    .replace(/__GLOBSTAR_SLASH__/g, '(?:/|/.+/)')
    .replace(/__GLOBSTAR__/g, '.*')
    .replace(/__STAR__/g, '[^/]*')
    .replace(/__QMARK__/g, '.')

  return new RegExp(`^${regexStr}$`).test(filePath)
}

/** Glob syntax that `matchGlob` reads as literal text. It can be part of a real folder name, such as `[slug]`. */
export const hasUnsupportedGlob = (pattern: string): boolean =>
  /[[\]{}|\\]|[@!+?*]\(|^[!/]/.test(pattern.replace(/\{[^{}]*,[^{}]*\}/g, ''))

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.next', '.nuxt', 'dist', 'build',
  'out', 'coverage', '.turbo', '.cache', '.vercel', 'vendor',
])

/**
 * Recursively walk a directory, returning all files. A missing directory has none; one that cannot be read is an error,
 * because its tests would look removed. `everything` also lists the skipped folders, except packages and hidden ones (such
 * as a second checkout), and passes over what it cannot read, since it covers the whole project.
 */
function walkDir(dir: string, everything = false): string[] {
  const results: string[] = []

  try {
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        if (everything ? entry.name === 'node_modules' || entry.name.startsWith('.') : SKIP_DIRS.has(entry.name)) continue
        results.push(...walkDir(fullPath, everything))
      } else if (everything || entry.isFile()) {
        results.push(fullPath)
      }
    }
  } catch (error) {
    if (error instanceof CLIError) throw error
    const { code } = error as NodeJS.ErrnoException
    if (code !== 'ENOENT' && !everything) throw new CLIError(`Cannot read folder ${dir} (${code}). Fix its permissions and try again.`, ExitCode.ConfigError)
  }

  return results
}

/**
 * Extract the static directory prefix from a glob pattern.
 * e.g. '_supercheck_/**\/*.pw.ts' -> '_supercheck_'
 */
function getGlobStaticPrefix(pattern: string): string | null {
  const parts = pattern.split('/').slice(0, -1) // the last part is the file
  const staticParts: string[] = []
  for (const part of parts) {
    if (part.includes('*') || part.includes('?') || part.includes('{') || part.includes('[')) break
    staticParts.push(part)
  }
  return staticParts.length > 0 ? staticParts.join('/') : null
}

/** The path that patterns, references and the state file use for a test: relative, with `/` on Windows too. */
export const testFilePath = (cwd: string, file: string, path: Pick<typeof nodePath, 'relative' | 'sep'> = nodePath): string => path.relative(cwd, file).split(path.sep).join('/')

function walkRootsOf(cwd: string, patterns: { playwright?: string; k6?: string }): Set<string> {
  // Collect unique root directories to walk based on glob static prefixes
  const walkRoots = new Set<string>()
  for (const pattern of [patterns.playwright, patterns.k6]) {
    if (!pattern) continue
    const prefix = getGlobStaticPrefix(pattern)
    if (prefix) {
      walkRoots.add(resolve(cwd, prefix))
    } else {
      // Fallback: no static prefix means we must walk cwd
      walkRoots.add(cwd)
    }
  }

  // Deduplicate: if cwd is in the set, it subsumes everything else
  if (walkRoots.has(cwd) && walkRoots.size > 1) {
    walkRoots.clear()
    walkRoots.add(cwd)
  }
  return walkRoots
}

/**
 * Every file in the project and the test folders that has a test's UUID in its name, by that UUID in lower case. Unlike `discoverFiles` this
 * includes files that are empty, in a skipped folder or not matched by a pattern.
 */
export function testFilesById(cwd: string, patterns: { playwright?: string; k6?: string }): Map<string, string> {
  const files = new Map<string, string>()
  for (const root of walkRootsOf(cwd, patterns).add(cwd)) {
    for (const file of walkDir(root, true)) {
      const id = extractUuidFromFilename(basename(file))
      if (id) files.set(id.toLowerCase(), testFilePath(cwd, file))
    }
  }
  return files
}

/**
 * Discover test files matching glob patterns from the config.
 */
export function discoverFiles(
  cwd: string,
  patterns: { playwright?: string; k6?: string },
): DiscoveredFile[] {
  const allFiles: string[] = []
  for (const root of walkRootsOf(cwd, patterns)) {
    allFiles.push(...walkDir(root))
  }

  const discovered: DiscoveredFile[] = []

  for (const absPath of allFiles) {
    const relPath = testFilePath(cwd, absPath)
    const name = basename(absPath)

    if (patterns.playwright && matchGlob(relPath, patterns.playwright)) {
      discovered.push({
        absolutePath: absPath,
        relativePath: relPath,
        filename: name,
        type: 'playwright',
      })
    } else if (patterns.k6 && matchGlob(relPath, patterns.k6)) {
      discovered.push({
        absolutePath: absPath,
        relativePath: relPath,
        filename: name,
        type: 'k6',
      })
    }
  }

  logger.debug(`Discovered ${discovered.length} test files`)
  return discovered
}

/**
 * Read a file's content as a UTF-8 string, or return null on error.
 */
export function readFileContent(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf-8')
  } catch {
    logger.warn(`Cannot read file: ${filePath}`)
    return null
  }
}

/**
 * Get file size in bytes.
 */
export function getFileSize(filePath: string): number {
  try {
    return statSync(filePath).size
  } catch {
    return 0
  }
}
