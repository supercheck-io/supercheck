import { describe, it, expect } from '@jest/globals'
import { redact, redactText } from '../redact.js'

describe('redactText query parameters', () => {
  it('masks credential parameters but keeps measurements and limits that mention a token', () => {
    const out = redactText('target https://example.com/stream?first_token_ms=800&max_tokens=64&access_token=xyz&api_key=k1&token_max=s3cr3t&auth_sec=abc')
    expect(out).toContain('first_token_ms=800')
    expect(out).toContain('max_tokens=64')
    expect(out).not.toContain('xyz')
    for (const secret of ['k1', 's3cr3t', 'abc']) expect(out).not.toContain(secret)
  })
})

it('masks a login in a URL without its slashes, which is still a valid URL', () => {
  for (const url of ['https:user:hunter2@example.com/health', 'https:/user:hunter2@example.com/health']) {
    expect(redactText(`target ${url}`)).toBe('target https://REDACTED@example.com/health')
  }
  expect(redactText('Unsupported protocol http: use https:')).toBe('Unsupported protocol http: use https:')
})

it('masks a whole URL whose password holds a quote, and a link after text that only looks like one', () => {
  expect(redactText("https:alice:pa'ss@example.com/health")).toBe('https://REDACTED@example.com/health')
  const text = redactText("see https:alice:pa'ss@example.com/health now")
  expect(text).not.toMatch(/alice|pa'ss|ss@/)
  expect(text).toContain('example.com/health now')
  // An address in the query is not the end of a login: the key after it stays masked.
  for (const slashes of ['', '//']) {
    expect(redactText(`see https:${slashes}example.com:443?email=a@b.example&api_key=hunter2`)).not.toContain('hunter2')
    expect(redactText(`see https:${slashes}alice:pa?ss@example.com/health`)).not.toContain('pa?ss')
  }
  expect(redactText('{"protocol":"https:","user":"a@b.example"}')).toBe('{"protocol":"https:","user":"a@b.example"}')
  expect(redactText('see [https:](https://example.com/?api_key=hunter2)')).not.toContain('hunter2')
  expect(redactText('[https://a.example](https://b.example/?api_key=hunter2)')).not.toContain('hunter2')
})

it('leaves an author or authority parameter readable', () => {
  for (const key of ['author', 'authors', 'authority']) expect(redactText(`https://example.com/books?${key}=Alice`)).toContain('Alice')
  for (const key of ['auth', 'authorization', 'x_auth_sec']) expect(redactText(`https://example.com/books?${key}=Alice`)).not.toContain('Alice')
})

it('masks a login behind any scheme, and stays fast on a long dotted or dashed text', () => {
  expect(redactText('postgres://app:hunter2@db.example/x git+ssh://u:hunter2@h x_redis://u:hunter2@h')).toBe('postgres://REDACTED@db.example/x git+ssh://REDACTED@h x_redis://REDACTED@h')
  const start = performance.now()
  for (const text of ['a.'.repeat(50_000), 'sk-a'.repeat(25_000)]) expect(redactText(text)).toBe(text)
  expect(performance.now() - start).toBeLessThan(1_000)
})

it('reads past broken links to the one that holds a credential, and hides the rest after hundreds', () => {
  const broken = 'http://a:'.repeat(100)
  expect(redactText(`${broken}https://b.example/?api_key=hunter2`)).toBe(`${broken}https://b.example/?api_key=REDACTED`)
  expect(redactText(`${'http://a:'.repeat(10_000)}https://b.example/?api_key=hunter2`)).not.toContain('hunter2')
})

it('hides a login that has only a password', () => {
  expect(redactText('redis://:hunter2@cache:6379/0')).toBe('redis://REDACTED@cache:6379/0')
  expect(redactText('https://:hunter2@host.example/x')).not.toContain('hunter2')
  expect(redact({ script: "connect('redis://:hunter2@cache:6379/0')" }).script).not.toContain('hunter2')
})

it('stays fast on long text made of things that only look like links, and lets no credential through', () => {
  const started = performance.now()
  for (const part of ['[https:](', 'https:a:']) {
    expect(redactText(`${part.repeat(20_000)}https://host.example/?token=hunter2`)).not.toContain('hunter2')
  }
  expect(performance.now() - started).toBeLessThan(3_000)
})
