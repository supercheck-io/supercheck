/**
 * Shared utilities for test filename generation and script metadata handling.
 */
import { posix } from 'node:path'

/**
 * Convert a string to a URL/filesystem-friendly slug.
 * Used for generating human-readable test filenames from titles.
 *
 * @example
 *   slugify('Homepage Check')   // 'homepage-check'
 *   slugify('load-test')        // 'load-test'
 *   slugify('  Spaced  Title ') // 'spaced-title'
 */
export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .trim()
      .replace(/[^\w\s-]/g, '') // Remove non-word chars (except spaces and hyphens)
      .replace(/[\s_]+/g, '-') // Replace spaces/underscores with hyphens
      .replace(/-+/g, '-') // Collapse multiple hyphens
      .replace(/^-|-$/g, '') // Trim leading/trailing hyphens
      .slice(0, 50) || 'test' // Limit length, fallback to 'test'
  ).replace(/^(con|prn|aux|nul|com\d|lpt\d)$/, '$1-test') // Windows reserves these names whatever the extension
}

/**
 * Generate a test filename with a human-readable slug prefix.
 *
 * Format: `{slug}.{uuid}.{pw|k6}.ts`
 *
 * The slug makes files identifiable at a glance in the file explorer,
 * while the UUID ensures stable, deterministic paths that survive
 * test renames (the UUID is the canonical identifier).
 *
 * @example
 *   testFilename('019c49bd-...', 'Homepage Check', 'playwright')
 *   // → 'homepage-check.019c49bd-....pw.ts'
 */
export function testFilename(
  testId: string,
  title: string,
  testType: 'playwright' | 'k6',
): string {
  const ext = testType === 'k6' ? '.k6.ts' : '.pw.ts'
  const slug = slugify(title)
  return `${slug}.${testId}${ext}`
}

/**
 * Regex for extracting a UUID from the end of a filename stem.
 * Matches UUID v1–v7 at the end of the string or preceded by a dot separator.
 */
const UUID_EXTRACT_REGEX =
  /(?:^|\.)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/**
 * Extract the UUID from a test filename (with or without slug prefix).
 *
 * Handles both old format (`{uuid}.pw.ts`) and new format (`{slug}.{uuid}.pw.ts`).
 *
 * @returns The UUID string, or `undefined` if no UUID found.
 */
export function extractUuidFromFilename(filename: string): string | undefined {
  const base = filename.split(/[/\\]/).pop() ?? filename
  const stem = base.replace(/\.(?:pw|k6|spec)\.[jt]s$/, '')
  const match = UUID_EXTRACT_REGEX.exec(stem)
  return match ? match[1] : undefined
}

/** One spelling for the path of a test file: `./_supercheck_/a.pw.ts`, `_supercheck_\a.pw.ts` and `a.pw.ts` are the same test. */
export const normalizeTestRef = (ref: string): string => posix.normalize(ref.replace(/\\/g, '/')).replace(/^_supercheck_\//, '')

/** Local-only annotations injected by `supercheck pull`; stripped before diff and deploy. */
// `@type {import('x').Y}` is a JSDoc type expression, not our annotation. A title may start with a brace.
const METADATA_KEYS = 'title|priority|tags|type(?!\\s*\\{)'
type MetadataKey = 'title' | 'priority' | 'tags' | 'type'

const LINE_ENTRY = new RegExp(`^\\s*\\/\\/\\s*@(${METADATA_KEYS})\\s+(\\S.*?)\\s*$`)
// An empty title line is still a header line: it names nothing, but the annotations below it count.
const EMPTY_TITLE_LINE = /^\s*\/\/\s*@title\s*$/
const DOC_ENTRY = new RegExp(`^(\\s*\\*\\s*)@(${METADATA_KEYS})\\s+(.*?)\\s*(\\*\\/)?\\s*$`)

const DOC_TYPE_WORD = /^(?:browser|api|database|custom|agent|performance|playwright|k6)$/i

interface Header { kind: 'line' | 'jsdoc' | 'none'; first: number; last: number }

/**
 * The header is the only place annotations live: the leading run of `// @key value` lines, or a multi-line
 * JSDoc block at the very top (after optional blank lines). Anything later in the script is never touched.
 */
function findHeader(lines: string[]): Header {
  let i = 0
  while (i < lines.length && lines[i].trim() === '') i++
  if (i >= lines.length) return { kind: 'none', first: 0, last: -1 }
  const top = lines[i].trimStart()
  if (top.startsWith('/**')) {
    if (top.includes('*/')) return { kind: 'none', first: 0, last: -1 } // single-line JSDoc: leave it alone
    for (let j = i + 1; j < lines.length; j++) if (lines[j].includes('*/')) return { kind: 'jsdoc', first: i, last: j }
    return { kind: 'none', first: 0, last: -1 }
  }
  let j = i
  while (j < lines.length && (LINE_ENTRY.test(lines[j]) || EMPTY_TITLE_LINE.test(lines[j]))) j++
  return j > i ? { kind: 'line', first: i, last: j - 1 } : { kind: 'none', first: 0, last: -1 }
}

function entryAt(header: Header, line: string, index: number): { key: string; value: string } | undefined {
  if (header.kind === 'line') {
    if (EMPTY_TITLE_LINE.test(line)) return { key: 'title', value: '' }
    const m = LINE_ENTRY.exec(line)
    return m ? { key: m[1], value: m[2] } : undefined
  }
  if (header.kind === 'jsdoc' && index > header.first && index <= header.last) {
    const m = DOC_ENTRY.exec(line)
    // A JSDoc `@type string` is someone else's tag; only a known type word is ours.
    if (m && m[2] === 'type' && !DOC_TYPE_WORD.test(m[3])) return undefined
    return m ? { key: m[2], value: m[3] } : undefined
  }
  return undefined
}

/**
 * Strip `@title`, `@priority`, `@tags` and `@type` annotations from the script header (see `findHeader`).
 * They are a local-only convenience injected by `supercheck pull`, not part of the test.
 */
export function stripTitleMetadata(script: string): string {
  const lines = script.split('\n')
  const header = findHeader(lines)
  if (header.kind === 'none') return script
  const out: string[] = []
  lines.forEach((line, index) => {
    const inHeader = index >= header.first && index <= header.last
    if (!inHeader || !entryAt(header, line, index)) { out.push(line); return }
    // A closing `*/` on the same line must survive.
    if (header.kind === 'jsdoc' && line.includes('*/')) out.push(' */' + (line.endsWith('\r') ? '\r' : ''))
  })
  // Old pulls left one blank line after the leading `//` run; drop it with the run.
  if (header.kind === 'line' && out[header.first]?.trim() === '') out.splice(header.first, 1)
  return out.join('\n')
}

/** Whether the annotations live in a `// @key` run, a JSDoc block, or nowhere. */
export function headerKind(script: string): Header['kind'] {
  return findHeader(script.split('\n')).kind
}

const AGENT_IMPORT = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"`]@supercheck\/agent-test['"`]/
/** True when the script loads @supercheck/agent-test at runtime; comments and `import type` don't count. */
export function importsAgentTest(script: string): boolean {
  const code = script
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    // Up to the type import's own module string only: semicolonless code must not swallow the next import.
    .replace(/\bimport\s+type\b[^'"`]*['"`][^'"`]*['"`]/g, '')
  return AGENT_IMPORT.test(code)
}
/** The test type a script declares: its `@type` header, else 'agent' when it imports the agent SDK. */
export function scriptTestType(script: string): string | undefined {
  return readScriptMetadata(script, 'type') ?? (importsAgentTest(script) ? 'agent' : undefined)
}

/** The non-browser, non-performance type a script declares, which can only run in the cloud. */
export function remoteOnlyTestType(script: string): string | undefined {
  const type = scriptTestType(script)?.toLowerCase()
  return type && ['agent', 'api', 'database', 'custom'].includes(type) ? type : undefined
}

/** Reads a header annotation's value, or `undefined` when the header has none. */
export function readScriptMetadata(script: string, key: MetadataKey): string | undefined {
  const lines = script.split('\n')
  const header = findHeader(lines)
  for (let index = header.first; index <= header.last; index++) {
    const entry = entryAt(header, lines[index], index)
    if (entry?.key === key) return entry.value.trim()
  }
  return undefined
}

/** A value as an annotation can hold it. */
export const singleLine = (value: string): string => value.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()

/**
 * Sets a header annotation: updates an existing one, adds to a multi-line JSDoc header or to the leading
 * `// @key` run, or otherwise prepends `// @key value` plus a blank line.
 */
export function setScriptMetadata(script: string, key: MetadataKey, value: string): string {
  const cr = script.includes('\r\n') ? '\r' : ''
  const lines = script.split('\n')
  const header = findHeader(lines)
  // Server-supplied values must stay on one line and cannot close a JSDoc block.
  value = singleLine(value)
  if (header.kind === 'jsdoc') value = value.replace(/\*\//g, '* /')
  for (let index = header.first; index <= header.last; index++) {
    const entry = entryAt(header, lines[index], index)
    if (entry?.key !== key) continue
    lines[index] = header.kind === 'line'
      ? `// @${key} ${value}${cr}`
      : lines[index].replace(DOC_ENTRY, (_m, head: string, _k: string, _v: string, close?: string) => `${head}@${key} ${value}${close ? ' */' : ''}${cr}`)
    return lines.join('\n')
  }
  if (header.kind === 'jsdoc') {
    lines.splice(header.first + 1, 0, ` * @${key} ${value}${cr}`)
    return lines.join('\n')
  }
  if (header.kind === 'line') {
    lines.splice(header.last + 1, 0, `// @${key} ${value}${cr}`)
    return lines.join('\n')
  }
  return `// @${key} ${value}${cr}\n${cr}\n${script}`
}
