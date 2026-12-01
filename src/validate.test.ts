import { describe, expect, it } from 'vitest'
import { validateDomain } from './domains.ts'
import { isValidAppName, isValidHostname, isValidImageTag, isValidPreviewLabel } from './validate.ts'

describe('isValidAppName', () => {
  it('accepts ordinary names', () => {
    for (const name of ['demo', 'my-app', 'my_app', 'api.v2', 'App1', 'a'])
      expect(isValidAppName(name), name).toBe(true)
  })

  it('rejects path separators, traversal, leading punctuation and non-strings', () => {
    for (const name of ['', '..', '../x', 'a/b', 'a\\b', '.env', '-rf', '_x', 'a b', 'a\nb', 'a:b', 'x'.repeat(64)]) {
      expect(isValidAppName(name), JSON.stringify(name)).toBe(false)
    }
    expect(isValidAppName(undefined)).toBe(false)
    expect(isValidAppName(42)).toBe(false)
  })
})

describe('isValidPreviewLabel', () => {
  it('accepts tags used as labels', () => {
    for (const label of ['pr-21', 'feat-foo', 'v1.2.3', 'sha-abc123'])
      expect(isValidPreviewLabel(label), label).toBe(true)
  })

  it('rejects anything that could leave its directory or break a hostname', () => {
    for (const label of ['../x', 'a/b', 'a b', 'a@sha256:abc', ''])
      expect(isValidPreviewLabel(label), label).toBe(false)
  })
})

describe('isValidImageTag', () => {
  it('follows the Docker tag grammar', () => {
    expect(isValidImageTag('latest')).toBe(true)
    expect(isValidImageTag('v1.2.3_rc-1')).toBe(true)
    expect(isValidImageTag('.hidden')).toBe(false)
    expect(isValidImageTag('a/b')).toBe(false)
    expect(isValidImageTag('a:b')).toBe(false)
    expect(isValidImageTag('x'.repeat(129))).toBe(false)
  })
})

describe('isValidHostname', () => {
  it('accepts hostnames', () => {
    for (const host of [
      'example.com',
      'a.b.example.com',
      'preview-pr-1.app.example.com',
      'localhost',
      'xn--bcher-kva.de'
    ]) {
      expect(isValidHostname(host), host).toBe(true)
    }
  })

  it('rejects paths, ports, wildcards, empty labels and over-long names', () => {
    for (const host of [
      '',
      'a/b.example.com',
      '../x',
      'example.com:443',
      '*.example.com',
      'a..b',
      '.a',
      'a.',
      '-a.com'
    ]) {
      expect(isValidHostname(host), host).toBe(false)
    }
    expect(isValidHostname(`${'a'.repeat(63)}.`.repeat(4) + 'com')).toBe(false)
  })
})

describe('validateDomain (hostname check)', () => {
  it('accepts hostnames and well-formed wildcards', () => {
    expect(() => validateDomain('app.example.com')).not.toThrow()
    expect(() => validateDomain('*.example.com')).not.toThrow()
  })

  it('rejects values that are not hostnames', () => {
    for (const domain of ['../../etc/passwd', 'a.example.com/x', '*.exa mple.com', '*.a/b.com', '']) {
      expect(() => validateDomain(domain), domain).toThrow()
    }
    expect(() => validateDomain(42 as unknown as string)).toThrow()
  })
})
