import { command, stripAnsi } from '../src/command'
import { describe, expect, test } from '../src/test'

describe('CLI Command Testing (`besting/command`)', () => {
  test('strips ANSI codes cleanly', () => {
    expect(stripAnsi('\x1B[32mPASS\x1B[0m all tests')).toBe('PASS all tests')
  })

  test('runs interactive CLI scripts in isolated temp dirs and asserts output & files', async () => {
    const script = `
      const fs = require('node:fs')
      process.stdout.write('Project name? ')
      const chunks = []
      for await (const chunk of process.stdin) chunks.push(chunk)
      const name = Buffer.concat(chunks).toString('utf8').trim()
      fs.writeFileSync('project.json', JSON.stringify({ name, ok: true }))
      console.log('Created ' + name)
    `

    using res = await command('bun', ['cli.js'])
      .inTempDir()
      .withFile('cli.js', script)
      .expectsQuestion('Project name?', 'stacks-app')
      .expectsOutputToContain('Created stacks-app')
      .doesntExpectOutput('ERROR')
      .assertExitCode(0)
      .assertFileExists('project.json')

    res.assertSucceeded().assertJsonFile('project.json', json => json.where('name', 'stacks-app').where('ok', true))
  })
})
