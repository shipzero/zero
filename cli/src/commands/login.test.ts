import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureGitignore } from './login.ts'

const originalCwd = process.cwd()
let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zero-login-test-'))
  process.chdir(dir)
})

afterEach(() => {
  process.chdir(originalCwd)
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('ensureGitignore', () => {
  it('creates a .gitignore when the project has none', () => {
    ensureGitignore()
    const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf-8')
    expect(content).toContain('.zero/')
  })

  it('appends .zero/ to an existing .gitignore', () => {
    fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n')
    ensureGitignore()
    const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf-8')
    expect(content).toContain('node_modules/')
    expect(content).toContain('.zero/')
  })

  it('leaves a .gitignore that already ignores .zero untouched', () => {
    fs.writeFileSync(path.join(dir, '.gitignore'), '.zero/\n')
    ensureGitignore()
    const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf-8')
    expect(content).toBe('.zero/\n')
  })
})
