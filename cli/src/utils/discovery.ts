import { existsSync, readdirSync, statSync, readFileSync } from 'node:fs'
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
 * because its tests would look removed. With `unreadable`, it is added there instead, and links are listed too.
 */
function walkDir(dir: string, skip: (name: string, path: string) => boolean = (name) => SKIP_DIRS.has(name), unreadable?: Set<string>): string[] {
  const results: string[] = []

  try {
    const entries = readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        if (skip(entry.name, fullPath)) continue
        for (const file of walkDir(fullPath, skip, unreadable)) results.push(file)
      } else if (unreadable || entry.isFile()) {
        results.push(fullPath)
      }
    }
  } catch (error) {
    if (error instanceof CLIError) throw error
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT') return results
    if (!unreadable) throw new CLIError(`Cannot read folder ${dir} (${code}). Fix its permissions and try again.`, ExitCode.ConfigError)
    unreadable.add(dir)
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
  return walkRoots
}

/**
 * Every file in the project and the test folders that has a test's UUID in its name, by that UUID, and the folders that could
 * not be read. Unlike `discoverFiles` this includes files that are empty, in a skipped folder or not matched by a pattern.
 */
export function testFilesById(cwd: string, patterns: { playwright?: string; k6?: string }): { files: Map<string, string>; unreadable: string[] } {
  const files = new Map<string, string>()
  const unreadable = new Set<string>()
  const elsewhere = new Set<string>()
  // A folder with its own `.git` is another checkout, whose files say nothing about this one.
  const skip = (name: string, path: string) => name === 'node_modules' || name === '.git' || existsSync(resolve(path, '.git'))
  const found = [...walkRootsOf(cwd, patterns).add(resolve(cwd, '_supercheck_'))].flatMap((root) => walkDir(root, skip, unreadable))
  for (const file of walkDir(cwd, skip, elsewhere)) found.push(file) // too many for push(...files) in a large project
  // Outside the test folders a closed hidden folder is a tool's own data, such as a database volume.
  for (const folder of elsewhere) if (!testFilePath(cwd, folder).split('/').some((part) => part.startsWith('.'))) unreadable.add(folder)
  for (const file of found) {
    const id = extractUuidFromFilename(basename(file))
    if (id) files.set(id, testFilePath(cwd, file))
  }
  return { files, unreadable: [...unreadable].map((folder) => testFilePath(cwd, folder) || '.') }
}

/**
 * Discover test files matching glob patterns from the config.
 */
export function discoverFiles(
  cwd: string,
  patterns: { playwright?: string; k6?: string },
): DiscoveredFile[] {
  // A set, because one test folder can be inside another.
  const allFiles = new Set([...walkRootsOf(cwd, patterns)].flatMap((root) => walkDir(root)))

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
