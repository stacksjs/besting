import * as fs from 'node:fs'
import * as path from 'node:path'
import process from 'node:process'
import { describe, expect, it } from 'bun:test'
import { craft } from '../src/craft'

const APP_PATH = path.resolve(import.meta.dir, '../../../dist/Besting.app')
const CAN_RUN = process.platform === 'darwin' && fs.existsSync(APP_PATH)

describe('Besting.app Native macOS E2E (stx + Craft)', () => {
  it.skipIf(!CAN_RUN)('boots pure AppKit + zig-js, loads workspace state, navigates all sections, and renders non-blank frames', async () => {
    const shotDir = process.env.BESTING_SHOT_DIR
    if (shotDir)
      fs.mkdirSync(shotDir, { recursive: true })

    await craft.withApp({
      appPath: APP_PATH,
      timeout: 20_000,
      env: {
        BESTING_WORKSPACE: path.resolve(import.meta.dir, '../../..'),
      },
    }, async (app) => {
      app.assertPureNative()
      app.assertNoSessionError()
      app.assertNoErrors()

      await app.waitForNode('besting-main', { timeout: 10_000 })
      await app.waitForNode('overview-pane', { timeout: 10_000 })
      await app.waitForText('besting', { timeout: 10_000 })
      await app.waitForText('Bun ', { timeout: 10_000 })

      const overviewShot = shotDir ? path.join(shotDir, 'overview.png') : undefined
      await app.assertNonBlankScreenshot('main', overviewShot)

      // Open & close Workspace Switcher popover
      await app.click('workspace-switcher')
      await app.waitForNode('workspace-switcher-panel', { timeout: 5000 })
      await app.click('workspace-switcher')

      // Switch to Tests section & verify side-by-side SplitView + detail trace
      await app.click('nav-tests')
      await app.waitForNode('tests-section', { timeout: 5000 })
      await app.waitForNode('tests-split', { timeout: 5000 })
      await app.waitForText('No output captured yet', { timeout: 5000 })
      const testsShot = shotDir ? path.join(shotDir, 'tests.png') : undefined
      await app.assertNonBlankScreenshot('main', testsShot)

      // Switch to Mutations section
      await app.click('nav-mutations')
      await app.waitForNode('mutations-section', { timeout: 5000 })
      const mutationsShot = shotDir ? path.join(shotDir, 'mutations.png') : undefined
      await app.assertNonBlankScreenshot('main', mutationsShot)

      // Switch to Audit & Health section
      await app.click('nav-audit')
      await app.waitForNode('audit-section', { timeout: 5000 })
      const auditShot = shotDir ? path.join(shotDir, 'audit.png') : undefined
      await app.assertNonBlankScreenshot('main', auditShot)

      // Return to Overview
      await app.click('nav-overview')
      await app.waitForNode('overview-pane', { timeout: 5000 })

      app.assertNoErrors()
      expect(app.snapshot()?.webViews ?? 0).toBe(0)
    })
  }, 30_000)
})
