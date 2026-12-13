import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, test } from '../src/test'

function collectMarkdownFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir))
    return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory())
      collectMarkdownFiles(full, out)
    else if (entry.name.endsWith('.md'))
      out.push(full)
  }
  return out
}

describe('Documentation Integrity', () => {
  test('all docs and README have balanced code fences, language tags, and zero stale rpx placeholders', () => {
    const repoRoot = path.resolve(import.meta.dir, '../../..')
    const mdFiles = [
      path.join(repoRoot, 'README.md'),
      ...collectMarkdownFiles(path.join(repoRoot, 'docs')),
    ].filter(f => fs.existsSync(f))

    expect(mdFiles.length).toBeGreaterThan(5)

    for (const file of mdFiles) {
      const content = fs.readFileSync(file, 'utf8')
      const rel = path.relative(repoRoot, file)

      // No stale rpx copy left behind
      expect(content).not.toContain('@stacksjs/rpx')
      expect(content).not.toContain('reverse-proxy.config')

      // Check balanced fenced code blocks & explicit language tags on openers
      const lines = content.split(/\r?\n/)
      let inFence = false
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim()
        if (trimmed.startsWith('```')) {
          if (!inFence) {
            const lang = trimmed.slice(3).trim()
            if (!lang)
              throw new Error(`${rel}:${i + 1}: code fence missing language tag`)
            inFence = true
          }
          else {
            inFence = false
          }
        }
      }
      if (inFence)
        throw new Error(`${rel}: unclosed fenced code block`)
    }
  })
})
